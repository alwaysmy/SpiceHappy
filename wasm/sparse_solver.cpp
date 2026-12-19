// Sparse LU solver exported to WASM.
// Default build with -DSPICEHAPPY_USE_KLU uses SuiteSparse KLU 2.3.6 (BTF + AMD/COLAMD +
// Gilbert-Peierls left-looking LU + in-place klu_refactor), the industry-standard SPICE
// circuit matrix solver. Compiling without -DSPICEHAPPY_USE_KLU falls back to Eigen SparseLU.
//
// ABI: see docs/wasm-solver-design.md. No exceptions cross the boundary.
//   slu_factorize(n, nnz, indptr, indices, data)    -> 0 ok / 1 singular / 2 bad args
//   slu_analyze_r(n, nnz, indptr, indices, data)    -> 0 ok / 1 singular / 2 bad args / 3 symbolic failed / 4 pattern mismatch
//   slu_factor_r(data)                              -> 0 ok / 1 numeric failed / 2 no pattern / 5 structure changed
//   slu_factor_solve_r(data, b, x, tol_ratio)       -> 0 ok / 1 numeric or residual failed / 2 no pattern / 5 structure changed
//   slu_pattern_n_r() / slu_pattern_nnz_r()         -> sizes of the cached real pattern (0 = none)
//   slu_analyze_c(n, nnz, indptr, indices, re, im)  -> 0 ok / 1 singular / 2 bad args / 3 symbolic failed / 4 pattern mismatch
//   slu_factor_c(re, im)                            -> 0 ok / 1 numeric failed / 2 no pattern / 5 structure changed
//   slu_pattern_n_c() / slu_pattern_nnz_c()         -> sizes of the cached complex pattern (0 = none)
//   slu_has_simd128()                               -> 1 if compiled with -msimd128 else 0
//   slu_backend_id()                                -> 2 = SuiteSparse KLU, 1 = Eigen SparseLU
//   slu_solve_batch(nrhs, B, X) / slu_solve_batch_c -> column-major multi-RHS solve

#include <algorithm>
#include <cmath>
#include <complex>
#include <cstdint>
#include <cstring>
#include <memory>
#include <unordered_map>
#include <utility>
#include <vector>

#ifdef SPICEHAPPY_USE_KLU
#include "klu.h"
#else
#include <Eigen/Sparse>
#include <Eigen/SparseLU>
#endif

#ifdef SPICEHAPPY_USE_KLU

// Canonical sorted CSC builder (merges duplicates & drops explicit zeros)
struct CanonicalRealCSC {
  int n = 0;
  std::vector<int> Ap;
  std::vector<int> Ai;
  std::vector<double> Ax;
  // caller CSC position -> Ax index (-1 if explicit zero at analyze time)
  std::vector<int> pos_map;
  bool had_duplicates = false;
  bool is_identity_map = false;
};

static bool build_canonical_real(int n, int nnz, const int* indptr, const int* indices,
                                 const double* data, CanonicalRealCSC& out, bool build_map) {
  out.n = n;
  out.Ap.assign(static_cast<size_t>(n + 1), 0);
  out.Ai.clear();
  out.Ax.clear();
  out.had_duplicates = false;
  out.is_identity_map = false;
  if (build_map) out.pos_map.assign(static_cast<size_t>(nnz), -1);
  else out.pos_map.clear();

  struct Entry { int row; double val; int caller_k; };
  std::vector<Entry> col_entries;
  for (int j = 0; j < n; ++j) {
    const int start = indptr[j];
    const int end = indptr[j + 1];
    if (start < 0 || end < start || end > nnz) return false;
    col_entries.clear();
    for (int k = start; k < end; ++k) {
      const int r = indices[k];
      if (r < 0 || r >= n) return false;
      const double v = data[k];
      if (!build_map && v == 0.0) continue;
      col_entries.push_back({r, v, k});
    }
    std::sort(col_entries.begin(), col_entries.end(),
              [](const Entry& a, const Entry& b) { return a.row < b.row; });
    out.Ap[static_cast<size_t>(j)] = static_cast<int>(out.Ai.size());
    for (const auto& e : col_entries) {
      if (!out.Ai.empty() && static_cast<int>(out.Ai.size()) > out.Ap[static_cast<size_t>(j)] &&
          out.Ai.back() == e.row) {
        out.Ax.back() += e.val;
        out.had_duplicates = true;
      } else {
        const int idx = static_cast<int>(out.Ai.size());
        out.Ai.push_back(e.row);
        out.Ax.push_back(e.val);
        if (build_map) out.pos_map[static_cast<size_t>(e.caller_k)] = idx;
      }
    }
  }
  out.Ap[static_cast<size_t>(n)] = static_cast<int>(out.Ai.size());
  if (build_map && !out.had_duplicates && static_cast<int>(out.Ai.size()) == nnz) {
    bool ident = true;
    for (int k = 0; k < nnz; ++k) {
      if (out.pos_map[static_cast<size_t>(k)] != k) { ident = false; break; }
    }
    out.is_identity_map = ident;
  }
  return true;
}

struct CanonicalComplexCSC {
  int n = 0;
  std::vector<int> Ap;
  std::vector<int> Ai;
  // Interleaved [re0, im0, re1, im1, ...] as required by klu_z_*
  std::vector<double> Az;
  std::vector<int> pos_map;
  bool had_duplicates = false;
};

static bool build_canonical_complex(int n, int nnz, const int* indptr, const int* indices,
                                    const double* data_re, const double* data_im,
                                    CanonicalComplexCSC& out, bool build_map) {
  out.n = n;
  out.Ap.assign(static_cast<size_t>(n + 1), 0);
  out.Ai.clear();
  out.Az.clear();
  out.had_duplicates = false;
  if (build_map) out.pos_map.assign(static_cast<size_t>(nnz), -1);
  else out.pos_map.clear();

  struct Entry { int row; double re; double im; int caller_k; };
  std::vector<Entry> col_entries;
  for (int j = 0; j < n; ++j) {
    const int start = indptr[j];
    const int end = indptr[j + 1];
    if (start < 0 || end < start || end > nnz) return false;
    col_entries.clear();
    for (int k = start; k < end; ++k) {
      const int r = indices[k];
      if (r < 0 || r >= n) return false;
      const double re = data_re[k], im = data_im[k];
      if (!build_map && re == 0.0 && im == 0.0) continue;
      col_entries.push_back({r, re, im, k});
    }
    std::sort(col_entries.begin(), col_entries.end(),
              [](const Entry& a, const Entry& b) { return a.row < b.row; });
    out.Ap[static_cast<size_t>(j)] = static_cast<int>(out.Ai.size());
    for (const auto& e : col_entries) {
      if (!out.Ai.empty() && static_cast<int>(out.Ai.size()) > out.Ap[static_cast<size_t>(j)] &&
          out.Ai.back() == e.row) {
        const size_t base = (out.Ai.size() - 1) * 2;
        out.Az[base] += e.re;
        out.Az[base + 1] += e.im;
        out.had_duplicates = true;
      } else {
        const int idx = static_cast<int>(out.Ai.size());
        out.Ai.push_back(e.row);
        out.Az.push_back(e.re);
        out.Az.push_back(e.im);
        if (build_map) out.pos_map[static_cast<size_t>(e.caller_k)] = idx;
      }
    }
  }
  out.Ap[static_cast<size_t>(n)] = static_cast<int>(out.Ai.size());
  return true;
}

static CanonicalRealCSC g_kr;
static klu_common g_common_r;
static klu_symbolic* g_sym_r = nullptr;
static klu_numeric* g_num_r = nullptr;
static int g_n = 0;
static int g_status = 0;
static int g_nnz_r = 0;
static uint32_t g_pattern_epoch = 0;
static std::vector<double> g_res_acc;

static CanonicalComplexCSC g_kc;
static klu_common g_common_c;
static klu_symbolic* g_sym_c = nullptr;
static klu_numeric* g_num_c = nullptr;
static int g_nc = 0;
static int g_statusc = 0;
static int g_nnz_c = 0;

static void free_klu_real() {
  ++g_pattern_epoch;
  if (g_num_r) { klu_free_numeric(&g_num_r, &g_common_r); g_num_r = nullptr; }
  if (g_sym_r) { klu_free_symbolic(&g_sym_r, &g_common_r); g_sym_r = nullptr; }
}

static void free_klu_complex() {
  if (g_num_c) { klu_z_free_numeric(&g_num_c, &g_common_c); g_num_c = nullptr; }
  if (g_sym_c) { klu_free_symbolic(&g_sym_c, &g_common_c); g_sym_c = nullptr; }
}

static bool klu_r_ok() {
  return g_num_r != nullptr && g_common_r.status == KLU_OK;
}

static bool klu_c_ok() {
  return g_num_c != nullptr && g_common_c.status == KLU_OK;
}

static void nr_mos_clear_trial();

extern "C" {

int slu_factorize(int n, int nnz, const int* indptr, const int* indices, const double* data) {
  nr_mos_clear_trial();
  if (n <= 0 || nnz < 0 || !indptr || !indices || !data) return 2;
  free_klu_real();
  klu_defaults(&g_common_r);
  g_n = n;
  g_nnz_r = 0;
  g_status = 2;
  if (!build_canonical_real(n, nnz, indptr, indices, data, g_kr, false)) return 2;
  if (g_kr.Ai.empty()) { g_status = 1; return 1; }
  g_sym_r = klu_analyze(n, g_kr.Ap.data(), g_kr.Ai.data(), &g_common_r);
  if (!g_sym_r || g_common_r.status != KLU_OK) { free_klu_real(); g_status = 1; return 1; }
  g_num_r = klu_factor(g_kr.Ap.data(), g_kr.Ai.data(), g_kr.Ax.data(), g_sym_r, &g_common_r);
  if (!klu_r_ok()) { free_klu_real(); g_status = 1; return 1; }
  g_status = 0;
  return 0;
}

int slu_analyze_r(int n, int nnz, const int* indptr, const int* indices, const double* data) {
  nr_mos_clear_trial();
  if (n <= 0 || nnz <= 0 || !indptr || !indices || !data) return 2;
  free_klu_real();
  klu_defaults(&g_common_r);
  g_n = n;
  g_nnz_r = 0;
  g_status = 2;
  if (!build_canonical_real(n, nnz, indptr, indices, data, g_kr, true)) return 2;
  if (g_kr.Ai.empty() || g_kr.had_duplicates) { g_kr.pos_map.clear(); return 4; }
  g_sym_r = klu_analyze(n, g_kr.Ap.data(), g_kr.Ai.data(), &g_common_r);
  if (!g_sym_r || g_common_r.status != KLU_OK) { free_klu_real(); g_kr.pos_map.clear(); g_status = 3; return 3; }
  g_num_r = klu_factor(g_kr.Ap.data(), g_kr.Ai.data(), g_kr.Ax.data(), g_sym_r, &g_common_r);
  if (!klu_r_ok()) { free_klu_real(); g_kr.pos_map.clear(); g_status = 1; return 1; }
  g_nnz_r = nnz;
  g_status = 0;
  return 0;
}

int slu_factor_r(const double* data) {
  nr_mos_clear_trial();
  if (!data || g_nnz_r <= 0 || !g_sym_r) return 2;
  if (static_cast<int>(g_kr.pos_map.size()) != g_nnz_r) return 5;
  for (int k = 0; k < g_nnz_r; ++k) {
    const int pos = g_kr.pos_map[static_cast<size_t>(k)];
    if (pos < 0) {
      if (data[k] != 0.0) { g_status = 5; return 5; }
      continue;
    }
    g_kr.Ax[static_cast<size_t>(pos)] = data[k];
  }
  // Fast path: in-place klu_refactor (zero heap allocations per Newton step).
  // Safety guard: if pivot growth causes singularity or poor rcond, automatically re-factorize with partial pivoting.
  bool need_full = (g_num_r == nullptr);
  if (!need_full) {
    klu_refactor(g_kr.Ap.data(), g_kr.Ai.data(), g_kr.Ax.data(), g_sym_r, g_num_r, &g_common_r);
    if (g_common_r.status != KLU_OK) {
      need_full = true;
    } else {
      klu_rcond(g_sym_r, g_num_r, &g_common_r);
      if (g_common_r.status != KLU_OK || !(g_common_r.rcond > 1e-12)) {
        need_full = true;
      }
    }
  }
  if (need_full) {
    if (g_num_r) { klu_free_numeric(&g_num_r, &g_common_r); g_num_r = nullptr; }
    g_num_r = klu_factor(g_kr.Ap.data(), g_kr.Ai.data(), g_kr.Ax.data(), g_sym_r, &g_common_r);
    if (!klu_r_ok()) {
      if (g_num_r) { klu_free_numeric(&g_num_r, &g_common_r); g_num_r = nullptr; }
      g_status = 1;
      return 1;
    }
  }
  g_status = 0;
  return 0;
}

int slu_pattern_n_r() { return g_nnz_r > 0 ? g_n : 0; }
int slu_pattern_nnz_r() { return g_nnz_r; }

int slu_solve(const double* b, double* x) {
  if (!b || !x || g_n <= 0 || !g_sym_r || !g_num_r) return 2;
  if (x != b) std::memcpy(x, b, static_cast<size_t>(g_n) * sizeof(double));
  const int ok = klu_solve(g_sym_r, g_num_r, g_n, 1, x, &g_common_r);
  if (!ok || g_common_r.status != KLU_OK) { g_status = 1; return 1; }
  g_status = 0;
  return 0;
}

int slu_factor_solve_r(const double* data, const double* b, double* x, double tol_ratio) {
  nr_mos_clear_trial();
  if (!data || !b || !x || !(tol_ratio > 0.0) || g_n <= 0 || g_nnz_r <= 0 || !g_sym_r) return 2;
  if (static_cast<int>(g_kr.pos_map.size()) != g_nnz_r) { g_status = 5; return 5; }
  if (g_kr.is_identity_map) {
    std::memcpy(g_kr.Ax.data(), data, static_cast<size_t>(g_nnz_r) * sizeof(double));
  } else {
    for (int k = 0; k < g_nnz_r; ++k) {
      const int pos = g_kr.pos_map[static_cast<size_t>(k)];
      if (pos < 0) {
        if (data[k] != 0.0) { g_status = 5; return 5; }
        continue;
      }
      g_kr.Ax[static_cast<size_t>(pos)] = data[k];
    }
  }

  auto check_residual = [&](const double* sol) -> bool {
    if (static_cast<int>(g_res_acc.size()) < g_n) g_res_acc.resize(static_cast<size_t>(g_n));
    double* acc = g_res_acc.data();
    std::fill_n(acc, g_n, 0.0);
    const int* Ap = g_kr.Ap.data();
    const int* Ai = g_kr.Ai.data();
    const double* Ax = g_kr.Ax.data();
    for (int j = 0; j < g_n; ++j) {
      const double xj = sol[j];
      if (!std::isfinite(xj)) return false;
      const int end = Ap[j + 1];
      for (int k = Ap[j]; k < end; ++k) {
        acc[Ai[k]] += Ax[k] * xj;
      }
    }
    double max_res = 0.0;
    double scale = 1.0;
    for (int i = 0; i < g_n; ++i) {
      const double r = std::fabs(acc[i] - b[i]);
      if (!std::isfinite(r)) return false;
      if (r > max_res) max_res = r;
      const double sb = std::fabs(b[i]);
      if (sb > scale) scale = sb;
    }
    return max_res <= tol_ratio * scale;
  };

  bool used_refactor = false;
  bool need_full = (g_num_r == nullptr);
  if (!need_full) {
    klu_refactor(g_kr.Ap.data(), g_kr.Ai.data(), g_kr.Ax.data(), g_sym_r, g_num_r, &g_common_r);
    if (g_common_r.status != KLU_OK) {
      need_full = true;
    } else {
      klu_rcond(g_sym_r, g_num_r, &g_common_r);
      if (g_common_r.status != KLU_OK || !(g_common_r.rcond > 1e-12)) {
        need_full = true;
      } else {
        used_refactor = true;
      }
    }
  }
  if (need_full) {
    if (g_num_r) { klu_free_numeric(&g_num_r, &g_common_r); g_num_r = nullptr; }
    g_num_r = klu_factor(g_kr.Ap.data(), g_kr.Ai.data(), g_kr.Ax.data(), g_sym_r, &g_common_r);
    if (!klu_r_ok()) {
      if (g_num_r) { klu_free_numeric(&g_num_r, &g_common_r); g_num_r = nullptr; }
      g_status = 1;
      return 1;
    }
  }

  if (x != b) std::memcpy(x, b, static_cast<size_t>(g_n) * sizeof(double));
  int ok = klu_solve(g_sym_r, g_num_r, g_n, 1, x, &g_common_r);
  bool res_ok = (ok && g_common_r.status == KLU_OK) && check_residual(x);

  if (!res_ok && used_refactor) {
    if (g_num_r) { klu_free_numeric(&g_num_r, &g_common_r); g_num_r = nullptr; }
    g_num_r = klu_factor(g_kr.Ap.data(), g_kr.Ai.data(), g_kr.Ax.data(), g_sym_r, &g_common_r);
    if (!klu_r_ok()) {
      if (g_num_r) { klu_free_numeric(&g_num_r, &g_common_r); g_num_r = nullptr; }
      g_status = 1;
      return 1;
    }
    if (x != b) std::memcpy(x, b, static_cast<size_t>(g_n) * sizeof(double));
    ok = klu_solve(g_sym_r, g_num_r, g_n, 1, x, &g_common_r);
    res_ok = (ok && g_common_r.status == KLU_OK) && check_residual(x);
  }

  if (!res_ok) {
    g_status = 1;
    return 1;
  }
  g_status = 0;
  return 0;
}

// ---------------------------------------------------------------------------
// Zero-copy WASM Newton-Raphson kernel for Level-1 MOSFET sparse circuits
// ---------------------------------------------------------------------------
struct NrMosState {
  bool ready = false;
  uint32_t pattern_epoch = 0;
  int n_nodes = 0;
  int n_size = 0;
  int n_mos = 0;
  bool has_any_gamma = false;
  std::vector<int> d, g, s, b;
  std::vector<double> pol, vto0, beta, lam, gamma, phi, sqrt_phi, isat, vt, vcrit;
  std::vector<uint8_t> has_bd, has_bs;
  // 11 active slots per MOSFET mapped directly into g_kr.Ax indices (-1 = ground/unused)
  std::vector<int> ax_slots;
  // n_nodes diagonal slots mapped directly into g_kr.Ax indices (-1 = unused)
  std::vector<int> diag_ax_slots;
  // Persistent scratch & bypass cache (zero per-step heap allocations)
  std::vector<double> step_ax;
  std::vector<double> work_z;
  std::vector<double> prev_x;
  std::vector<double> nxt_vm;
  std::vector<double> state_vm;
  std::vector<double> trial_vm;
  bool step_ax_loaded = false;
  bool has_state_vm = false;
  bool has_trial_vm = false;
  std::vector<uint8_t> cache_valid;
  std::vector<double> cache_v;     // 5 * n_mos
  std::vector<double> cache_stamp; // 8 * n_mos: gm,gds,gmb,ieq,gbd,ieqBd,gbs,ieqBs
  std::vector<double> cache_vov;   // n_mos: overdrive margin for safe region-interior bypass
  std::vector<double> cache_idd;   // n_mos: signed drain current for SPICE3 current-error bypass guard
};

static NrMosState g_nr_mos;

static void nr_mos_clear_trial() {
  g_nr_mos.has_trial_vm = false;
}

static inline double nr_limit(double vnew, double vold, double max_step) {
  const double dv = vnew - vold;
  if (dv > max_step) return vold + max_step;
  if (dv < -max_step) return vold - max_step;
  return vnew;
}

static inline double nr_pnjlim(double vnew, double vold, double vt, double vcrit) {
  if (vnew > vcrit && std::fabs(vnew - vold) > 2.0 * vt) {
    const double max_step = 10.0 * vt;
    if (vold > 0.0) {
      const double arg = 1.0 + (vnew - vold) / vt;
      if (arg > 0.0) {
        const double dv = vt * std::log(arg);
        return vold + (dv > max_step ? max_step : (dv < -max_step ? -max_step : dv));
      }
      return vcrit > 0.0 ? vcrit : std::min(max_step, std::max(vt, 0.5 * vnew));
    }
    const double log_v = vnew > vt ? vt * std::log(vnew / vt) : 0.5 * vnew;
    const double cap = vcrit > 0.0 ? std::min(max_step, vcrit * 0.65) : max_step;
    const double stepped = std::min(cap, std::max(log_v, std::min(vnew, 2.0 * vt)));
    return stepped > 0.0 ? stepped : std::min(vnew, vt);
  }
  return vnew;
}

static inline double nr_fetlim(double vnew, double vold, double vto) {
  const double delv = vnew - vold;
  if (std::fabs(delv) <= 0.5) return vnew;
  const double vtsthi = std::fabs(2.0 * (vold - vto)) + 2.0;
  const double vtstlo = vtsthi * 0.5 + 2.0;
  const double vtox = vto + 3.5;
  if (vold >= vto) {
    if (vold >= vtox) {
      if (delv <= 0.0) {
        if (vnew >= vtox) {
          if (-delv > vtstlo) return vold - vtstlo;
        } else {
          return std::max(vnew, vto + 2.0);
        }
      } else if (delv >= vtsthi) {
        return vold + vtsthi;
      }
    } else if (delv <= 0.0) {
      return std::max(vnew, vto - 0.5);
    } else {
      return std::min(vnew, vto + 4.0);
    }
  } else if (delv <= 0.0) {
    if (-delv > vtsthi) return vold - vtsthi;
  } else {
    const double vtemp = vto + 0.5;
    if (vnew > vtemp) return vtemp;
  }
  return vnew;
}

static inline double nr_limit_vds(double vnew, double vold) {
  const double dv = vnew - vold;
  if (std::fabs(dv) <= 2.0) return vnew;
  const double max_step = std::max(2.0, std::fabs(vold) * 0.5 + 2.0);
  if (dv > max_step) return vold + max_step;
  if (dv < -max_step) return vold - max_step;
  return vnew;
}

int slu_nr_mos_setup(
    int n_nodes, int n_size, int n_mos,
    const int* d, const int* g, const int* s, const int* b,
    const double* pol, const double* vto0, const double* beta, const double* lam,
    const double* gamma, const double* phi, const double* isat, const double* vt, const double* vcrit,
    const int* mos_slots16, const int* diag_slots) {
  g_nr_mos.has_trial_vm = false;
  g_nr_mos.ready = false;
  if (n_nodes <= 0 || n_size <= 0 || n_nodes > n_size || n_size != g_n || n_mos <= 0 || !g_sym_r || g_nnz_r <= 0) return 2;
  if (static_cast<int>(g_kr.pos_map.size()) != g_nnz_r) return 2;
  if (!d || !g || !s || !b || !pol || !vto0 || !beta || !lam || !gamma || !phi || !isat || !vt || !vcrit || !mos_slots16 || !diag_slots) return 2;

  for (int m = 0; m < n_mos; ++m) {
    if (d[m] < -1 || d[m] >= n_nodes || g[m] < -1 || g[m] >= n_nodes ||
        s[m] < -1 || s[m] >= n_nodes || b[m] < -1 || b[m] >= n_nodes) {
      return 2;
    }
    if ((pol[m] != 1.0 && pol[m] != -1.0) ||
        !std::isfinite(vto0[m]) ||
        !std::isfinite(beta[m]) || beta[m] < 0.0 ||
        !std::isfinite(lam[m]) ||
        !std::isfinite(gamma[m]) || gamma[m] < 0.0 ||
        !std::isfinite(phi[m]) || phi[m] <= 0.0 ||
        !std::isfinite(isat[m]) || isat[m] < 0.0 ||
        !std::isfinite(vt[m]) || vt[m] <= 0.0 ||
        !std::isfinite(vcrit[m])) {
      return 2;
    }
  }

  g_nr_mos.n_nodes = n_nodes;
  g_nr_mos.n_size = n_size;
  g_nr_mos.n_mos = n_mos;
  g_nr_mos.has_any_gamma = false;
  const size_t nm = static_cast<size_t>(n_mos);
  g_nr_mos.d.assign(d, d + nm);
  g_nr_mos.g.assign(g, g + nm);
  g_nr_mos.s.assign(s, s + nm);
  g_nr_mos.b.assign(b, b + nm);
  g_nr_mos.pol.assign(pol, pol + nm);
  g_nr_mos.vto0.assign(vto0, vto0 + nm);
  g_nr_mos.beta.assign(beta, beta + nm);
  g_nr_mos.lam.assign(lam, lam + nm);
  g_nr_mos.gamma.assign(gamma, gamma + nm);
  g_nr_mos.phi.assign(phi, phi + nm);
  g_nr_mos.sqrt_phi.resize(nm);
  g_nr_mos.isat.assign(isat, isat + nm);
  g_nr_mos.vt.assign(vt, vt + nm);
  g_nr_mos.vcrit.assign(vcrit, vcrit + nm);
  g_nr_mos.has_bd.resize(nm);
  g_nr_mos.has_bs.resize(nm);
  g_nr_mos.ax_slots.assign(nm * 11, -1);
  for (int m = 0; m < n_mos; ++m) {
    g_nr_mos.sqrt_phi[static_cast<size_t>(m)] = std::sqrt(phi[m]);
    if (gamma[m] > 0.0) g_nr_mos.has_any_gamma = true;
    g_nr_mos.has_bd[static_cast<size_t>(m)] = (isat[m] > 0.0 && b[m] != d[m]) ? 1 : 0;
    g_nr_mos.has_bs[static_cast<size_t>(m)] = (isat[m] > 0.0 && b[m] != s[m]) ? 1 : 0;
    for (int k = 0; k < 11; ++k) {
      const int csc_pos = mos_slots16[m * 16 + k];
      if (csc_pos < -1 || csc_pos >= g_nnz_r) return 2;
      if (csc_pos >= 0) {
        const int ax_pos = g_kr.pos_map[static_cast<size_t>(csc_pos)];
        if (ax_pos < 0) return 5;
        g_nr_mos.ax_slots[static_cast<size_t>(m) * 11 + static_cast<size_t>(k)] = ax_pos;
      }
    }
  }
  g_nr_mos.diag_ax_slots.assign(static_cast<size_t>(n_nodes), -1);
  for (int i = 0; i < n_nodes; ++i) {
    const int csc_pos = diag_slots[i];
    if (csc_pos < -1 || csc_pos >= g_nnz_r) return 2;
    if (csc_pos >= 0) {
      const int ax_pos = g_kr.pos_map[static_cast<size_t>(csc_pos)];
      if (ax_pos < 0) return 5;
      g_nr_mos.diag_ax_slots[static_cast<size_t>(i)] = ax_pos;
    }
  }
  g_nr_mos.step_ax.resize(g_kr.Ax.size());
  g_nr_mos.work_z.resize(static_cast<size_t>(n_size));
  g_nr_mos.prev_x.resize(static_cast<size_t>(n_size));
  g_nr_mos.nxt_vm.resize(nm * 5);
  g_nr_mos.state_vm.assign(nm * 5, 0.0);
  g_nr_mos.trial_vm.assign(nm * 5, 0.0);
  g_nr_mos.step_ax_loaded = false;
  g_nr_mos.has_state_vm = false;
  g_nr_mos.has_trial_vm = false;
  g_nr_mos.cache_valid.assign(nm, 0);
  g_nr_mos.cache_v.assign(nm * 5, 0.0);
  g_nr_mos.cache_stamp.assign(nm * 8, 0.0);
  g_nr_mos.cache_vov.assign(nm, 0.0);
  g_nr_mos.cache_idd.assign(nm, 0.0);
  g_nr_mos.pattern_epoch = g_pattern_epoch;
  g_nr_mos.ready = true;
  return 0;
}

static int nr_mos_load_step_ax(const double* step_data) {
  g_nr_mos.step_ax_loaded = false;
  if (static_cast<int>(g_kr.pos_map.size()) != g_nnz_r) return -2;
  const size_t ax_len = g_kr.Ax.size();
  if (g_nr_mos.step_ax.size() != ax_len) g_nr_mos.step_ax.resize(ax_len);
  double* step_ax = g_nr_mos.step_ax.data();
  if (g_kr.is_identity_map) {
    if (ax_len < static_cast<size_t>(g_nnz_r)) return -2;
    std::memcpy(step_ax, step_data, static_cast<size_t>(g_nnz_r) * sizeof(double));
  } else {
    for (int k = 0; k < g_nnz_r; ++k) {
      const int pos = g_kr.pos_map[static_cast<size_t>(k)];
      if (pos < 0) {
        if (step_data[k] != 0.0) { g_status = 5; return -2; }
        continue;
      }
      step_ax[pos] = step_data[k];
    }
  }
  g_nr_mos.step_ax_loaded = true;
  return 0;
}

static int nr_mos_solve_core(
    const double* step_z, const double* init_prev_x,
    double* cur_vm, double gmin, int max_iters, int conservative, double tol_ratio,
    double* out_x, int* out_iters) {
  const size_t ax_len = g_kr.Ax.size();
  const double* step_ax = g_nr_mos.step_ax.data();
  const int n_nodes = g_nr_mos.n_nodes;
  const int n_size = g_nr_mos.n_size;
  const int n_mos = g_nr_mos.n_mos;
  const bool has_gamma = g_nr_mos.has_any_gamma;
  const int* mD = g_nr_mos.d.data();
  const int* mG = g_nr_mos.g.data();
  const int* mS = g_nr_mos.s.data();
  const int* mB = g_nr_mos.b.data();
  const double* mPol = g_nr_mos.pol.data();
  const double* mVto0 = g_nr_mos.vto0.data();
  const double* mBeta = g_nr_mos.beta.data();
  const double* mLam = g_nr_mos.lam.data();
  const double* mGamma = g_nr_mos.gamma.data();
  const double* mPhi = g_nr_mos.phi.data();
  const double* mSqrtPhi = g_nr_mos.sqrt_phi.data();
  const double* mIsat = g_nr_mos.isat.data();
  const double* mVt = g_nr_mos.vt.data();
  const double* mVcrit = g_nr_mos.vcrit.data();
  const uint8_t* mHasBd = g_nr_mos.has_bd.data();
  const uint8_t* mHasBs = g_nr_mos.has_bs.data();
  const int* axSlots = g_nr_mos.ax_slots.data();
  const int* diagSlots = g_nr_mos.diag_ax_slots.data();
  uint8_t* cValid = g_nr_mos.cache_valid.data();
  double* cV = g_nr_mos.cache_v.data();
  double* cStamp = g_nr_mos.cache_stamp.data();
  double* cVovArr = g_nr_mos.cache_vov.data();
  double* cIddArr = g_nr_mos.cache_idd.data();
  double* work_z = g_nr_mos.work_z.data();
  double* prev_x = g_nr_mos.prev_x.data();
  double* nxt_vm = g_nr_mos.nxt_vm.data();
  std::memcpy(prev_x, init_prev_x, static_cast<size_t>(n_size) * sizeof(double));

  const double EXP_P80 = std::exp(80.0);

  auto check_residual = [&](const double* sol, const double* rhs) -> bool {
    if (static_cast<int>(g_res_acc.size()) < n_size) g_res_acc.resize(static_cast<size_t>(n_size));
    double* acc = g_res_acc.data();
    std::fill_n(acc, n_size, 0.0);
    const int* Ap = g_kr.Ap.data();
    const int* Ai = g_kr.Ai.data();
    const double* Ax = g_kr.Ax.data();
    for (int j = 0; j < n_size; ++j) {
      const double xj = sol[j];
      if (!std::isfinite(xj)) return false;
      const int end = Ap[j + 1];
      for (int k = Ap[j]; k < end; ++k) acc[Ai[k]] += Ax[k] * xj;
    }
    double max_res = 0.0;
    double scale = 1.0;
    for (int i = 0; i < n_size; ++i) {
      const double r = std::fabs(acc[i] - rhs[i]);
      if (!std::isfinite(r)) return false;
      if (r > max_res) max_res = r;
      const double sb = std::fabs(rhs[i]);
      if (sb > scale) scale = sb;
    }
    return max_res <= tol_ratio * scale;
  };

  bool forceFullRestamp = false;
  bool axDirtyIncremental = false;
  int iterLimit = max_iters;
  for (int iter = 0; iter < iterLimit; ++iter) {
    *out_iters = iter + 1;
    double* Ax = g_kr.Ax.data();
    const bool fullRestamp = forceFullRestamp || (iter == 0) || ((iter & 7) == 0);
    forceFullRestamp = false;
    if (fullRestamp) {
      std::memcpy(Ax, step_ax, ax_len * sizeof(double));
      std::memcpy(work_z, step_z, static_cast<size_t>(n_size) * sizeof(double));
      axDirtyIncremental = false;
    }

    for (int m = 0, baseM = 0, mo = 0, o = 0; m < n_mos; ++m, baseM += 5, mo += 8, o += 11) {
      const double vgsIn = cur_vm[baseM];
      const double vdsIn = cur_vm[baseM + 1];
      const double vsbIn = has_gamma ? cur_vm[baseM + 2] : 0.0;
      const bool hasBd = mHasBd[m] == 1;
      const bool hasBs = mHasBs[m] == 1;
      const double vbd = hasBd ? cur_vm[baseM + 3] : 0.0;
      const double vbs = hasBs ? cur_vm[baseM + 4] : 0.0;

      double gm, gds, gmb, ieq, gbd, ieqBd, gbs, ieqBs;
      bool canBypass = false;
      if (cValid[m] == 1) {
        const double dvgs = vgsIn - cV[baseM];
        const double dvds = vdsIn - cV[baseM + 1];
        const double dvsb = has_gamma ? (vsbIn - cV[baseM + 2]) : 0.0;
        const double dvbd = hasBd ? (vbd - cV[baseM + 3]) : 0.0;
        const double dvbs = hasBs ? (vbs - cV[baseM + 4]) : 0.0;
        if (std::fabs(dvgs) <= 1e-5 * std::max(std::fabs(vgsIn), std::fabs(cV[baseM])) + 1e-7 &&
            std::fabs(dvds) <= 1e-5 * std::max(std::fabs(vdsIn), std::fabs(cV[baseM + 1])) + 1e-7 &&
            (!has_gamma || std::fabs(dvsb) <= 1e-5 * std::max(std::fabs(vsbIn), std::fabs(cV[baseM + 2])) + 1e-7) &&
            (!hasBd || std::fabs(dvbd) <= 1e-5 * std::max(std::fabs(vbd), std::fabs(cV[baseM + 3])) + 1e-7) &&
            (!hasBs || std::fabs(dvbs) <= 1e-5 * std::max(std::fabs(vbs), std::fabs(cV[baseM + 4])) + 1e-7) &&
            ((vdsIn < 0.0) == (cV[baseM + 1] < 0.0))) {
          const double cVov = cVovArr[m];
          const double gam = has_gamma ? mGamma[m] : 0.0;
          bool safeBody = true;
          double dvthBound = 0.0;
          if (gam > 0.0) {
            const bool cRev = cV[baseM + 1] < 0.0;
            const double cVsbEff = cRev ? (cV[baseM + 2] + cV[baseM + 1]) : cV[baseM + 2];
            const double nVsbEff = cRev ? (vsbIn + vdsIn) : vsbIn;
            const double cArg = mPhi[m] + cVsbEff;
            const double nArg = mPhi[m] + nVsbEff;
            const double minArg = std::min(cArg, nArg);
            const double maxArg = std::max(cArg, nArg);
            if (maxArg <= 0.01) {
              safeBody = true;
            } else if (minArg > 0.01) {
              safeBody = true;
              dvthBound = (gam / (2.0 * std::sqrt(minArg))) * std::fabs(nVsbEff - cVsbEff);
            } else {
              safeBody = false;
            }
          }
          const double vStep = std::fabs(dvgs) + std::fabs(dvds) + dvthBound;
          const bool safeVov = safeBody && std::fabs(cVov) > 1e-3 && vStep < 0.25 * std::fabs(cVov);
          const double cVdsAbs = std::fabs(cV[baseM + 1]);
          const bool safeSat = (cVov <= 0.0) || (std::fabs(cVdsAbs - cVov) > 1e-3 && vStep < 0.25 * std::fabs(cVdsAbs - cVov));
          if (safeVov && safeSat) {
            const double dIdEst = std::fabs(cStamp[mo] * dvgs + cStamp[mo + 1] * dvds - cStamp[mo + 2] * dvsb);
            const double idTol = 1e-5 * std::fabs(cIddArr[m]) + 1e-12;
            const bool safeBd = !hasBd || (std::fabs(cStamp[mo + 4] * dvbd) <= 1e-12);
            const bool safeBs = !hasBs || (std::fabs(cStamp[mo + 6] * dvbs) <= 1e-12);
            if (dIdEst <= idTol && safeBd && safeBs) {
              canBypass = true;
            }
          }
        }
      }
      if (canBypass) {
        if (!fullRestamp) continue;
        gm = cStamp[mo];
        gds = cStamp[mo + 1];
        gmb = cStamp[mo + 2];
        ieq = cStamp[mo + 3];
        gbd = cStamp[mo + 4];
        ieqBd = cStamp[mo + 5];
        gbs = cStamp[mo + 6];
        ieqBs = cStamp[mo + 7];
      } else {
        if (!fullRestamp) axDirtyIncremental = true;
        const double oldGm = fullRestamp ? 0.0 : cStamp[mo];
        const double oldGds = fullRestamp ? 0.0 : cStamp[mo + 1];
        const double oldGmb = fullRestamp ? 0.0 : cStamp[mo + 2];
        const double oldIeq = fullRestamp ? 0.0 : cStamp[mo + 3];
        const double oldGbd = fullRestamp ? 0.0 : cStamp[mo + 4];
        const double oldIeqBd = fullRestamp ? 0.0 : cStamp[mo + 5];
        const double oldGbs = fullRestamp ? 0.0 : cStamp[mo + 6];
        const double oldIeqBs = fullRestamp ? 0.0 : cStamp[mo + 7];

        const bool rev = vdsIn < 0.0;
        const double vds = rev ? -vdsIn : vdsIn;
        const double vgs = rev ? vgsIn - vdsIn : vgsIn;
        const double vsb = rev ? vsbIn + vdsIn : vsbIn;
        double vth = mVto0[m];
        double dvthDvsb = 0.0;
        if (has_gamma) {
          const double gam = mGamma[m];
          if (gam > 0.0) {
            const double rawArg = mPhi[m] + vsb;
            const bool clamped = rawArg <= 0.01;
            const double sArg = std::sqrt(clamped ? 0.01 : rawArg);
            if (vsb != 0.0) vth += gam * (sArg - mSqrtPhi[m]);
            dvthDvsb = clamped ? 0.0 : gam / (2.0 * sArg);
          }
        }
        const double vov = vgs - vth;
        double idd = 0.0;
        gm = 0.0;
        gds = 0.0;
        if (vov > 0.0) {
          const double beta = mBeta[m];
          const double lam = mLam[m];
          const double onePlusLam = 1.0 + lam * vds;
          if (vds < vov) {
            const double quad = vov * vds - 0.5 * vds * vds;
            idd = beta * quad * onePlusLam;
            gm = beta * vds * onePlusLam;
            gds = beta * (vov - vds) * onePlusLam + beta * quad * lam;
          } else {
            const double halfVov2 = 0.5 * vov * vov;
            idd = beta * halfVov2 * onePlusLam;
            gm = beta * vov * onePlusLam;
            gds = beta * halfVov2 * lam;
          }
        }
        gmb = gm * dvthDvsb;
        if (rev) {
          const double gmOrig = gm;
          idd = -idd;
          gm = -gmOrig;
          gds = gds + gmOrig + gmb;
          gmb = -gmb;
        }
        const double pol = mPol[m];
        ieq = pol * (idd - gm * vgsIn - gds * vdsIn + gmb * vsbIn);
        gbd = 0.0; ieqBd = 0.0;
        gbs = 0.0; ieqBs = 0.0;
        if (hasBd) {
          const double isat = mIsat[m];
          const double vtM = mVt[m];
          const double argBd = vbd / vtM;
          double exBd;
          if (argBd < -40.0) {
            exBd = 0.0;
            gbd = 1e-12;
          } else if (argBd > 80.0) {
            exBd = EXP_P80 * (1.0 + argBd - 80.0);
            gbd = (isat / vtM) * EXP_P80 + 1e-12;
          } else {
            exBd = std::exp(argBd);
            gbd = (isat / vtM) * exBd + 1e-12;
          }
          const double ibd = isat * (exBd - 1.0) + 1e-12 * vbd;
          ieqBd = pol * (ibd - gbd * vbd);
        }
        if (hasBs) {
          const double isat = mIsat[m];
          const double vtM = mVt[m];
          const double argBs = vbs / vtM;
          double exBs;
          if (argBs < -40.0) {
            exBs = 0.0;
            gbs = 1e-12;
          } else if (argBs > 80.0) {
            exBs = EXP_P80 * (1.0 + argBs - 80.0);
            gbs = (isat / vtM) * EXP_P80 + 1e-12;
          } else {
            exBs = std::exp(argBs);
            gbs = (isat / vtM) * exBs + 1e-12;
          }
          const double ibs = isat * (exBs - 1.0) + 1e-12 * vbs;
          ieqBs = pol * (ibs - gbs * vbs);
        }
        cValid[m] = 1;
        cV[baseM] = vgsIn; cV[baseM + 1] = vdsIn; cV[baseM + 2] = vsbIn; cV[baseM + 3] = vbd; cV[baseM + 4] = vbs;
        cStamp[mo] = gm; cStamp[mo + 1] = gds; cStamp[mo + 2] = gmb; cStamp[mo + 3] = ieq;
        cStamp[mo + 4] = gbd; cStamp[mo + 5] = ieqBd; cStamp[mo + 6] = gbs; cStamp[mo + 7] = ieqBs;
        cVovArr[m] = vov;
        cIddArr[m] = idd;

        if (!fullRestamp) {
          gm -= oldGm;
          gds -= oldGds;
          gmb -= oldGmb;
          ieq -= oldIeq;
          gbd -= oldGbd;
          ieqBd -= oldIeqBd;
          gbs -= oldGbs;
          ieqBs -= oldIeqBs;
        }
      }

      const double gSum = gm + gds + gmb;
      if (axSlots[o] >= 0) Ax[axSlots[o]] += gds + gbd;
      if (axSlots[o + 1] >= 0) Ax[axSlots[o + 1]] += gm;
      if (axSlots[o + 3] >= 0) Ax[axSlots[o + 3]] -= gSum;
      if (axSlots[o + 4] >= 0) Ax[axSlots[o + 4]] += gSum + gbs;
      if (axSlots[o + 5] >= 0) Ax[axSlots[o + 5]] -= gm;
      if (axSlots[o + 7] >= 0) Ax[axSlots[o + 7]] -= gds;
      if (gmb != 0.0 || gbd != 0.0 || gbs != 0.0) {
        if (axSlots[o + 2] >= 0) Ax[axSlots[o + 2]] += gmb - gbd;
        if (axSlots[o + 6] >= 0) Ax[axSlots[o + 6]] -= gmb + gbs;
        if (axSlots[o + 8] >= 0) Ax[axSlots[o + 8]] += gbd + gbs;
        if (axSlots[o + 9] >= 0) Ax[axSlots[o + 9]] -= gbd;
        if (axSlots[o + 10] >= 0) Ax[axSlots[o + 10]] -= gbs;
      }
      const int dIdx = mD[m];
      const int sIdx = mS[m];
      const int bIdx = mB[m];
      if (dIdx >= 0) work_z[dIdx] += ieqBd - ieq;
      if (sIdx >= 0) work_z[sIdx] += ieq + ieqBs;
      if (bIdx >= 0 && (ieqBd != 0.0 || ieqBs != 0.0)) work_z[bIdx] -= ieqBd + ieqBs;
    }

    if (fullRestamp && gmin > 0.0) {
      for (int i = 0; i < n_nodes; ++i) {
        if (diagSlots[i] >= 0) Ax[diagSlots[i]] += gmin;
      }
    }

    // Factor + Solve + Residual check (auto full-pivot fallback with rcond guard)
    bool used_refactor = false;
    bool need_full = (g_num_r == nullptr);
    if (!need_full) {
      klu_refactor(g_kr.Ap.data(), g_kr.Ai.data(), Ax, g_sym_r, g_num_r, &g_common_r);
      if (g_common_r.status != KLU_OK) {
        need_full = true;
      } else {
        klu_rcond(g_sym_r, g_num_r, &g_common_r);
        if (g_common_r.status != KLU_OK || !(g_common_r.rcond > 1e-12)) {
          need_full = true;
        } else {
          used_refactor = true;
        }
      }
    }
    if (need_full) {
      if (g_num_r) { klu_free_numeric(&g_num_r, &g_common_r); g_num_r = nullptr; }
      g_num_r = klu_factor(g_kr.Ap.data(), g_kr.Ai.data(), Ax, g_sym_r, &g_common_r);
      if (!klu_r_ok()) {
        if (g_num_r) { klu_free_numeric(&g_num_r, &g_common_r); g_num_r = nullptr; }
        if (axDirtyIncremental) {
          forceFullRestamp = true;
          if (iter + 1 >= iterLimit && iterLimit == max_iters) iterLimit = max_iters + 1;
          continue;
        }
        std::fill_n(cValid, n_mos, static_cast<uint8_t>(0));
        g_status = 1;
        return 0;
      }
    }
    std::memcpy(out_x, work_z, static_cast<size_t>(n_size) * sizeof(double));
    int ok = klu_solve(g_sym_r, g_num_r, n_size, 1, out_x, &g_common_r);
    bool res_ok = (ok && g_common_r.status == KLU_OK) && check_residual(out_x, work_z);
    if (!res_ok && used_refactor) {
      if (g_num_r) { klu_free_numeric(&g_num_r, &g_common_r); g_num_r = nullptr; }
      g_num_r = klu_factor(g_kr.Ap.data(), g_kr.Ai.data(), Ax, g_sym_r, &g_common_r);
      if (!klu_r_ok()) {
        if (g_num_r) { klu_free_numeric(&g_num_r, &g_common_r); g_num_r = nullptr; }
        if (axDirtyIncremental) {
          forceFullRestamp = true;
          if (iter + 1 >= iterLimit && iterLimit == max_iters) iterLimit = max_iters + 1;
          continue;
        }
        std::fill_n(cValid, n_mos, static_cast<uint8_t>(0));
        g_status = 1;
        return 0;
      }
      std::memcpy(out_x, work_z, static_cast<size_t>(n_size) * sizeof(double));
      ok = klu_solve(g_sym_r, g_num_r, n_size, 1, out_x, &g_common_r);
      res_ok = (ok && g_common_r.status == KLU_OK) && check_residual(out_x, work_z);
    }
    if (!res_ok) {
      if (axDirtyIncremental) {
        forceFullRestamp = true;
        if (iter + 1 >= iterLimit && iterLimit == max_iters) iterLimit = max_iters + 1;
        continue;
      }
      std::fill_n(cValid, n_mos, static_cast<uint8_t>(0));
      g_status = 1;
      return 0;
    }

    // Update MOSFET states + junction delta + cutoff/conduction region-crossing guard
    double jDelta = 0.0;
    bool regionChanged = false;
    for (int m = 0, baseM = 0; m < n_mos; ++m, baseM += 5) {
      const int sIdx = mS[m];
      const int dIdx = mD[m];
      const int gIdx = mG[m];
      const double pol = mPol[m];
      const double vsVal = sIdx >= 0 ? out_x[sIdx] : 0.0;
      const double vdVal = dIdx >= 0 ? out_x[dIdx] : 0.0;
      const double rawGs = pol * ((gIdx >= 0 ? out_x[gIdx] : 0.0) - vsVal);
      const double rawDs = pol * (vdVal - vsVal);
      const double prevGs = cur_vm[baseM];
      const double prevDs = cur_vm[baseM + 1];
      double limGs = nr_fetlim(rawGs, prevGs, mVto0[m]);
      double limDs = nr_limit_vds(rawDs, prevDs);
      if (conservative) {
        limGs = nr_limit(limGs, prevGs, 0.25);
        limDs = nr_limit(limDs, prevDs, 0.35);
      }
      nxt_vm[baseM] = limGs;
      nxt_vm[baseM + 1] = limDs;
      const double d1 = std::fabs(limGs - prevGs);
      if (!std::isfinite(d1)) jDelta = INFINITY;
      else if (d1 > jDelta) jDelta = d1;
      const double d2 = std::fabs(limDs - prevDs);
      if (!std::isfinite(d2)) jDelta = INFINITY;
      else if (d2 > jDelta) jDelta = d2;

      const bool hasBd = mHasBd[m] == 1;
      const bool hasBs = mHasBs[m] == 1;
      double limSb = cur_vm[baseM + 2];
      if (has_gamma || hasBd || hasBs) {
        const int bIdx = mB[m];
        const double vbVal = bIdx >= 0 ? out_x[bIdx] : 0.0;
        if (has_gamma) {
          const double rawSb = pol * (vsVal - vbVal);
          const double prevSb = cur_vm[baseM + 2];
          limSb = nr_limit(rawSb, prevSb, 1.0);
          nxt_vm[baseM + 2] = limSb;
          if (mGamma[m] > 0.0) {
            const double d3 = std::fabs(limSb - prevSb);
            if (!std::isfinite(d3)) jDelta = INFINITY;
            else if (d3 > jDelta) jDelta = d3;
          }
        } else {
          nxt_vm[baseM + 2] = cur_vm[baseM + 2];
        }
        if (hasBd) {
          const double rawBd = pol * (vbVal - vdVal);
          const double prevBd = cur_vm[baseM + 3];
          double limBd = nr_pnjlim(rawBd, prevBd, mVt[m], mVcrit[m]);
          if (conservative) limBd = nr_limit(limBd, prevBd, 0.2);
          nxt_vm[baseM + 3] = limBd;
          const double d4 = std::fabs(limBd - prevBd);
          if (!std::isfinite(d4)) jDelta = INFINITY;
          else if (d4 > jDelta) jDelta = d4;
        } else {
          nxt_vm[baseM + 3] = cur_vm[baseM + 3];
        }
        if (hasBs) {
          const double rawBs = pol * (vbVal - vsVal);
          const double prevBs = cur_vm[baseM + 4];
          double limBs = nr_pnjlim(rawBs, prevBs, mVt[m], mVcrit[m]);
          if (conservative) limBs = nr_limit(limBs, prevBs, 0.2);
          nxt_vm[baseM + 4] = limBs;
          const double d5 = std::fabs(limBs - prevBs);
          if (!std::isfinite(d5)) jDelta = INFINITY;
          else if (d5 > jDelta) jDelta = d5;
        } else {
          nxt_vm[baseM + 4] = cur_vm[baseM + 4];
        }
      } else {
        nxt_vm[baseM + 2] = cur_vm[baseM + 2];
        nxt_vm[baseM + 3] = cur_vm[baseM + 3];
        nxt_vm[baseM + 4] = cur_vm[baseM + 4];
      }

      if (!regionChanged) {
        const bool nextRev = limDs < 0.0;
        if ((prevDs < 0.0) != nextRev) {
          regionChanged = true;
        } else {
          const double nextVgs = nextRev ? (limGs - limDs) : limGs;
          double nextVth = mVto0[m];
          if (has_gamma && mGamma[m] > 0.0) {
            const double nextVsb = nextRev ? (limSb + limDs) : limSb;
            if (nextVsb != 0.0) {
              const double rawArg = mPhi[m] + nextVsb;
              nextVth += mGamma[m] * (std::sqrt(rawArg <= 0.01 ? 0.01 : rawArg) - mSqrtPhi[m]);
            }
          }
          const double nextVov = nextVgs - nextVth;
          if ((cVovArr[m] <= 0.0) != (nextVov <= 0.0)) {
            regionChanged = true;
          }
        }
      }
    }

    bool nodeConverged = !regionChanged && std::isfinite(jDelta) && (jDelta < 1e-6);
    if (nodeConverged) {
      for (int k = 0; k < n_nodes; ++k) {
        const double xNew = out_x[k];
        const double xOld = prev_x[k];
        if (!std::isfinite(xNew) || !std::isfinite(xOld)) { nodeConverged = false; break; }
        const double absDiff = std::fabs(xNew - xOld);
        const double tol = 1e-4 * std::max(std::fabs(xNew), std::fabs(xOld)) + 1e-6;
        if (!std::isfinite(absDiff) || !(absDiff <= tol)) { nodeConverged = false; break; }
      }
    }
    // VACASK / SPICE3 DEVconvTest: verify MOSFET channel & body-diode current KCL residuals
    if (nodeConverged) {
      for (int m = 0; m < n_mos; ++m) {
        const int baseM = 5 * m;
        const double vgsNew = nxt_vm[baseM];
        const double vdsNew = nxt_vm[baseM + 1];
        const double vsbNew = nxt_vm[baseM + 2];
        const double vbdNew = nxt_vm[baseM + 3];
        const double vbsNew = nxt_vm[baseM + 4];
        const double vgsOld = cur_vm[baseM];
        const double vdsOld = cur_vm[baseM + 1];
        const double vsbOld = cur_vm[baseM + 2];
        const double vbdOld = cur_vm[baseM + 3];
        const double vbsOld = cur_vm[baseM + 4];
        const bool chChanged = (vgsNew != vgsOld || vdsNew != vdsOld || vsbNew != vsbOld);
        const bool bdChanged = (mHasBd[m] != 0) && (vbdNew != vbdOld);
        const bool bsChanged = (mHasBs[m] != 0) && (vbsNew != vbsOld);
        if (!chChanged && !bdChanged && !bsChanged) continue;

        const int mo = 8 * m;
        if (chChanged) {
          const double gm = cStamp[mo];
          const double gds = cStamp[mo + 1];
          const double gmb = cStamp[mo + 2];
          const double ieq = cStamp[mo + 3];
          const double idPred = gm * vgsNew + gds * vdsNew - gmb * vsbNew + mPol[m] * ieq;

          const bool rev = vdsNew < 0.0;
          const double vds = rev ? -vdsNew : vdsNew;
          const double vgs = rev ? vgsNew - vdsNew : vgsNew;
          const double vsb = rev ? vsbNew + vdsNew : vsbNew;
          double vth = mVto0[m];
          if (has_gamma) {
            const double gam = mGamma[m];
            if (gam > 0.0 && vsb != 0.0) {
              const double rawArg = mPhi[m] + vsb;
              vth += gam * (std::sqrt(rawArg <= 0.01 ? 0.01 : rawArg) - mSqrtPhi[m]);
            }
          }
          const double vov = vgs - vth;
          double idActual = 0.0;
          if (vov > 0.0) {
            const double beta = mBeta[m];
            const double lam = mLam[m];
            const double onePlusLam = 1.0 + lam * vds;
            if (vds < vov) {
              idActual = beta * (vov * vds - 0.5 * vds * vds) * onePlusLam;
            } else {
              idActual = beta * (0.5 * vov * vov) * onePlusLam;
            }
          }
          if (rev) idActual = -idActual;

          const double err = std::fabs(idActual - idPred);
          const double tol = 1e-3 * std::max(std::fabs(idActual), std::fabs(idPred)) + 1e-12;
          if (!std::isfinite(err) || err > tol) {
            cValid[m] = 0;
            nodeConverged = false;
            break;
          }
        }
        if (bdChanged) {
          const double gbd = cStamp[mo + 4];
          const double ieqBd = cStamp[mo + 5];
          const double ibdPred = gbd * vbdNew + mPol[m] * ieqBd;
          const double isat = mIsat[m];
          const double vtM = mVt[m];
          const double argBd = vbdNew / vtM;
          double exBd;
          if (argBd < -40.0) {
            exBd = 0.0;
          } else if (argBd > 80.0) {
            exBd = EXP_P80 * (1.0 + argBd - 80.0);
          } else {
            exBd = std::exp(argBd);
          }
          const double ibdActual = isat * (exBd - 1.0) + 1e-12 * vbdNew;
          const double errBd = std::fabs(ibdActual - ibdPred);
          const double tolBd = 1e-3 * std::max(std::fabs(ibdActual), std::fabs(ibdPred)) + 1e-12;
          if (!std::isfinite(errBd) || errBd > tolBd) {
            cValid[m] = 0;
            nodeConverged = false;
            break;
          }
        }
        if (bsChanged) {
          const double gbs = cStamp[mo + 6];
          const double ieqBs = cStamp[mo + 7];
          const double ibsPred = gbs * vbsNew + mPol[m] * ieqBs;
          const double isat = mIsat[m];
          const double vtM = mVt[m];
          const double argBs = vbsNew / vtM;
          double exBs;
          if (argBs < -40.0) {
            exBs = 0.0;
          } else if (argBs > 80.0) {
            exBs = EXP_P80 * (1.0 + argBs - 80.0);
          } else {
            exBs = std::exp(argBs);
          }
          const double ibsActual = isat * (exBs - 1.0) + 1e-12 * vbsNew;
          const double errBs = std::fabs(ibsActual - ibsPred);
          const double tolBs = 1e-3 * std::max(std::fabs(ibsActual), std::fabs(ibsPred)) + 1e-12;
          if (!std::isfinite(errBs) || errBs > tolBs) {
            cValid[m] = 0;
            nodeConverged = false;
            break;
          }
        }
      }
    }
    std::memcpy(prev_x, out_x, static_cast<size_t>(n_size) * sizeof(double));
    std::memcpy(cur_vm, nxt_vm, static_cast<size_t>(n_mos) * 5 * sizeof(double));
    if (nodeConverged) {
      if (axDirtyIncremental) {
        // Re-stamp fresh from step_ax/step_z before accepting convergence so incremental
        // conductance subtraction (e.g. strong conduction -> cutoff) cannot hide cancellation.
        forceFullRestamp = true;
        if (iter + 1 >= iterLimit && iterLimit == max_iters) {
          iterLimit = max_iters + 1;
        }
        continue;
      }
      g_status = 0;
      return 1;
    }
  }
  std::fill_n(cValid, n_mos, static_cast<uint8_t>(0));
  g_status = 0;
  return 0;
}

// Returns: 1 = converged, 0 = did not converge / singular, -1 = bad args / not setup, -2 = pattern changed
int slu_nr_mos_solve(
    const double* step_data, const double* step_z, const double* init_prev_x,
    double* vm_io, double gmin, int max_iters, int conservative, double tol_ratio,
    double* out_x, int* out_iters) {
  g_nr_mos.has_trial_vm = false;
  if (!g_nr_mos.ready || g_nr_mos.pattern_epoch != g_pattern_epoch || !step_data || !step_z || !init_prev_x || !vm_io || !out_x || !out_iters) return -1;
  if (g_nr_mos.n_size != g_n || !g_sym_r || g_nnz_r <= 0 || !(tol_ratio > 0.0) || max_iters <= 0) return -1;
  const int load_rc = nr_mos_load_step_ax(step_data);
  if (load_rc != 0) return load_rc;
  return nr_mos_solve_core(step_z, init_prev_x, vm_io, gmin, max_iters, conservative, tol_ratio, out_x, out_iters);
}

// Seed resident MOSFET terminal state (5*n_mos doubles) inside WASM.
// Returns: 0 = ok, -1 = not setup / bad args
int slu_nr_mos_set_vm(const double* vm_in) {
  g_nr_mos.has_trial_vm = false;
  if (!g_nr_mos.ready || g_nr_mos.pattern_epoch != g_pattern_epoch || !vm_in || g_nr_mos.n_mos <= 0) return -1;
  const size_t vm_len = static_cast<size_t>(g_nr_mos.n_mos) * 5;
  if (g_nr_mos.state_vm.size() != vm_len) g_nr_mos.state_vm.resize(vm_len);
  if (g_nr_mos.trial_vm.size() != vm_len) g_nr_mos.trial_vm.resize(vm_len);
  std::memcpy(g_nr_mos.state_vm.data(), vm_in, vm_len * sizeof(double));
  g_nr_mos.has_state_vm = true;
  return 0;
}

// Commit the last converged trial_vm into resident state_vm (O(1) swap).
// Returns: 0 = ok, -1 = not setup / no converged trial
int slu_nr_mos_commit_vm() {
  if (!g_nr_mos.ready || g_nr_mos.pattern_epoch != g_pattern_epoch || !g_nr_mos.has_trial_vm) return -1;
  std::swap(g_nr_mos.state_vm, g_nr_mos.trial_vm);
  g_nr_mos.has_state_vm = true;
  g_nr_mos.has_trial_vm = false;
  return 0;
}

// Resident-state transient step NR solver:
// - step_data_or_null: pass NULL to reuse previously loaded step_ax (zero-copy skip when step scale/gC unchanged)
// - v_pred_or_null: pass predicted node voltages (length n_nodes) for in-WASM fetlim/pnjlim warm-start, or NULL to start from state_vm
// Returns: 1 = converged, 0 = did not converge / singular, -1 = bad args / not setup, -2 = pattern changed
int slu_nr_mos_solve_step(
    const double* step_data_or_null, const double* step_z, const double* init_prev_x,
    const double* v_pred_or_null, double gmin, int max_iters, int conservative, double tol_ratio,
    double* out_x, int* out_iters) {
  g_nr_mos.has_trial_vm = false;
  if (!g_nr_mos.ready || g_nr_mos.pattern_epoch != g_pattern_epoch || !g_nr_mos.has_state_vm) return -1;
  if (!step_z || !init_prev_x || !out_x || !out_iters) return -1;
  if (g_nr_mos.n_size != g_n || !g_sym_r || g_nnz_r <= 0 || !(tol_ratio > 0.0) || max_iters <= 0) return -1;

  if (step_data_or_null != nullptr) {
    const int load_rc = nr_mos_load_step_ax(step_data_or_null);
    if (load_rc != 0) return load_rc;
  } else if (!g_nr_mos.step_ax_loaded) {
    return -1;
  }

  const int n_mos = g_nr_mos.n_mos;
  const size_t vm_len = static_cast<size_t>(n_mos) * 5;
  const double* state_vm = g_nr_mos.state_vm.data();
  double* trial_vm = g_nr_mos.trial_vm.data();
  if (v_pred_or_null != nullptr) {
    const bool has_gamma = g_nr_mos.has_any_gamma;
    const int* mD = g_nr_mos.d.data();
    const int* mG = g_nr_mos.g.data();
    const int* mS = g_nr_mos.s.data();
    const int* mB = g_nr_mos.b.data();
    const double* mPol = g_nr_mos.pol.data();
    const double* mVto0 = g_nr_mos.vto0.data();
    const double* mVt = g_nr_mos.vt.data();
    const double* mVcrit = g_nr_mos.vcrit.data();
    const uint8_t* mHasBd = g_nr_mos.has_bd.data();
    const uint8_t* mHasBs = g_nr_mos.has_bs.data();
    for (int m = 0, baseM = 0; m < n_mos; ++m, baseM += 5) {
      const int sIdx = mS[m];
      const int dIdx = mD[m];
      const int gIdx = mG[m];
      const double pol = mPol[m];
      const double vsVal = sIdx >= 0 ? v_pred_or_null[sIdx] : 0.0;
      const double vdVal = dIdx >= 0 ? v_pred_or_null[dIdx] : 0.0;
      const double rawGs = pol * ((gIdx >= 0 ? v_pred_or_null[gIdx] : 0.0) - vsVal);
      const double rawDs = pol * (vdVal - vsVal);
      trial_vm[baseM] = nr_fetlim(rawGs, state_vm[baseM], mVto0[m]);
      trial_vm[baseM + 1] = nr_limit_vds(rawDs, state_vm[baseM + 1]);
      const bool hasBd = mHasBd[m] == 1;
      const bool hasBs = mHasBs[m] == 1;
      if (has_gamma || hasBd || hasBs) {
        const int bIdx = mB[m];
        const double vbVal = bIdx >= 0 ? v_pred_or_null[bIdx] : 0.0;
        trial_vm[baseM + 2] = has_gamma ? nr_limit(pol * (vsVal - vbVal), state_vm[baseM + 2], 1.0) : state_vm[baseM + 2];
        trial_vm[baseM + 3] = hasBd ? nr_pnjlim(pol * (vbVal - vdVal), state_vm[baseM + 3], mVt[m], mVcrit[m]) : state_vm[baseM + 3];
        trial_vm[baseM + 4] = hasBs ? nr_pnjlim(pol * (vbVal - vsVal), state_vm[baseM + 4], mVt[m], mVcrit[m]) : state_vm[baseM + 4];
      } else {
        trial_vm[baseM + 2] = state_vm[baseM + 2];
        trial_vm[baseM + 3] = state_vm[baseM + 3];
        trial_vm[baseM + 4] = state_vm[baseM + 4];
      }
    }
  } else {
    std::memcpy(trial_vm, state_vm, vm_len * sizeof(double));
  }

  g_nr_mos.has_trial_vm = false;
  const int rc = nr_mos_solve_core(step_z, init_prev_x, trial_vm, gmin, max_iters, conservative, tol_ratio, out_x, out_iters);
  if (rc == 1) {
    g_nr_mos.has_trial_vm = true;
  }
  return rc;
}

void slu_dispose() {
  free_klu_real();
  g_kr = CanonicalRealCSC();
  g_res_acc.clear();
  g_nr_mos = NrMosState();
  g_n = 0;
  g_nnz_r = 0;
  g_status = 0;
}

int slu_last_error() { return g_status; }

int slu_factorize_c(int n, int nnz, const int* indptr, const int* indices,
                    const double* data_re, const double* data_im) {
  if (n <= 0 || nnz < 0 || !indptr || !indices || !data_re || !data_im) return 2;
  free_klu_complex();
  klu_defaults(&g_common_c);
  g_nc = n;
  g_nnz_c = 0;
  g_statusc = 2;
  if (!build_canonical_complex(n, nnz, indptr, indices, data_re, data_im, g_kc, false)) return 2;
  if (g_kc.Ai.empty()) { g_statusc = 1; return 1; }
  g_sym_c = klu_analyze(n, g_kc.Ap.data(), g_kc.Ai.data(), &g_common_c);
  if (!g_sym_c || g_common_c.status != KLU_OK) { free_klu_complex(); g_statusc = 1; return 1; }
  g_num_c = klu_z_factor(g_kc.Ap.data(), g_kc.Ai.data(), g_kc.Az.data(), g_sym_c, &g_common_c);
  if (!klu_c_ok()) { free_klu_complex(); g_statusc = 1; return 1; }
  g_statusc = 0;
  return 0;
}

int slu_analyze_c(int n, int nnz, const int* indptr, const int* indices,
                  const double* data_re, const double* data_im) {
  if (n <= 0 || nnz <= 0 || !indptr || !indices || !data_re || !data_im) return 2;
  free_klu_complex();
  klu_defaults(&g_common_c);
  g_nc = n;
  g_nnz_c = 0;
  g_statusc = 2;
  if (!build_canonical_complex(n, nnz, indptr, indices, data_re, data_im, g_kc, true)) return 2;
  if (g_kc.Ai.empty() || g_kc.had_duplicates) { g_kc.pos_map.clear(); return 4; }
  g_sym_c = klu_analyze(n, g_kc.Ap.data(), g_kc.Ai.data(), &g_common_c);
  if (!g_sym_c || g_common_c.status != KLU_OK) { free_klu_complex(); g_kc.pos_map.clear(); g_statusc = 3; return 3; }
  g_num_c = klu_z_factor(g_kc.Ap.data(), g_kc.Ai.data(), g_kc.Az.data(), g_sym_c, &g_common_c);
  if (!klu_c_ok()) { free_klu_complex(); g_kc.pos_map.clear(); g_statusc = 1; return 1; }
  g_nnz_c = nnz;
  g_statusc = 0;
  return 0;
}

int slu_factor_c(const double* data_re, const double* data_im) {
  if (!data_re || !data_im || g_nnz_c <= 0 || !g_sym_c) return 2;
  if (static_cast<int>(g_kc.pos_map.size()) != g_nnz_c) { g_statusc = 5; return 5; }
  for (int k = 0; k < g_nnz_c; ++k) {
    const int pos = g_kc.pos_map[static_cast<size_t>(k)];
    if (pos < 0) {
      if (data_re[k] != 0.0 || data_im[k] != 0.0) { g_statusc = 5; return 5; }
      continue;
    }
    const size_t base = static_cast<size_t>(pos) * 2;
    g_kc.Az[base] = data_re[k];
    g_kc.Az[base + 1] = data_im[k];
  }
  bool need_full = (g_num_c == nullptr);
  if (!need_full) {
    klu_z_refactor(g_kc.Ap.data(), g_kc.Ai.data(), g_kc.Az.data(), g_sym_c, g_num_c, &g_common_c);
    if (g_common_c.status != KLU_OK) {
      need_full = true;
    } else {
      klu_z_rcond(g_sym_c, g_num_c, &g_common_c);
      if (g_common_c.status != KLU_OK || !(g_common_c.rcond > 1e-12)) {
        need_full = true;
      }
    }
  }
  if (need_full) {
    if (g_num_c) { klu_z_free_numeric(&g_num_c, &g_common_c); g_num_c = nullptr; }
    g_num_c = klu_z_factor(g_kc.Ap.data(), g_kc.Ai.data(), g_kc.Az.data(), g_sym_c, &g_common_c);
    if (!klu_c_ok()) {
      if (g_num_c) { klu_z_free_numeric(&g_num_c, &g_common_c); g_num_c = nullptr; }
      g_statusc = 1;
      return 1;
    }
  }
  g_statusc = 0;
  return 0;
}

int slu_pattern_n_c() { return g_nnz_c > 0 ? g_nc : 0; }
int slu_pattern_nnz_c() { return g_nnz_c; }

int slu_solve_c(const double* b_re, const double* b_im, double* x_re, double* x_im) {
  if (!b_re || !b_im || !x_re || !x_im || g_nc <= 0 || !g_sym_c || !g_num_c) return 2;
  std::vector<double> bz(static_cast<size_t>(g_nc) * 2);
  for (int i = 0; i < g_nc; ++i) {
    bz[static_cast<size_t>(i) * 2] = b_re[i];
    bz[static_cast<size_t>(i) * 2 + 1] = b_im[i];
  }
  const int ok = klu_z_solve(g_sym_c, g_num_c, g_nc, 1, bz.data(), &g_common_c);
  if (!ok || g_common_c.status != KLU_OK) { g_statusc = 1; return 1; }
  for (int i = 0; i < g_nc; ++i) {
    x_re[i] = bz[static_cast<size_t>(i) * 2];
    x_im[i] = bz[static_cast<size_t>(i) * 2 + 1];
  }
  g_statusc = 0;
  return 0;
}

void slu_dispose_c() {
  free_klu_complex();
  g_kc = CanonicalComplexCSC();
  g_nc = 0;
  g_nnz_c = 0;
  g_statusc = 0;
}

int slu_last_error_c() { return g_statusc; }

int slu_has_simd128() {
#ifdef __wasm_simd128__
  return 1;
#else
  return 0;
#endif
}

int slu_backend_id() { return 2; } // 2 = SuiteSparse KLU

int slu_solve_batch(int nrhs, const double* B, double* X) {
  if (nrhs <= 0 || !B || !X || g_n <= 0 || !g_sym_r || !g_num_r) return 2;
  const size_t total = static_cast<size_t>(g_n) * static_cast<size_t>(nrhs);
  if (X != B) std::memcpy(X, B, total * sizeof(double));
  const int ok = klu_solve(g_sym_r, g_num_r, g_n, nrhs, X, &g_common_r);
  if (!ok || g_common_r.status != KLU_OK) { g_status = 1; return 1; }
  g_status = 0;
  return 0;
}

int slu_solve_batch_c(int nrhs, const double* b_re, const double* b_im, double* x_re, double* x_im) {
  if (nrhs <= 0 || !b_re || !b_im || !x_re || !x_im || g_nc <= 0 || !g_sym_c || !g_num_c) return 2;
  const size_t total = static_cast<size_t>(g_nc) * static_cast<size_t>(nrhs);
  std::vector<double> bz(total * 2);
  for (size_t i = 0; i < total; ++i) {
    bz[i * 2] = b_re[i];
    bz[i * 2 + 1] = b_im[i];
  }
  const int ok = klu_z_solve(g_sym_c, g_num_c, g_nc, nrhs, bz.data(), &g_common_c);
  if (!ok || g_common_c.status != KLU_OK) { g_statusc = 1; return 1; }
  for (size_t i = 0; i < total; ++i) {
    x_re[i] = bz[i * 2];
    x_im[i] = bz[i * 2 + 1];
  }
  g_statusc = 0;
  return 0;
}

} // extern "C"

#else // Eigen SparseLU fallback

using SpMat = Eigen::SparseMatrix<double>;
using Solver = Eigen::SparseLU<SpMat, Eigen::COLAMDOrdering<int>>;
using CSpMat = Eigen::SparseMatrix<std::complex<double>>;
using CSolver = Eigen::SparseLU<CSpMat, Eigen::COLAMDOrdering<int>>;

static SpMat g_A;
static std::unique_ptr<Solver> g_lu;
static int g_n = 0;
static int g_status = 0;
static int g_nnz_r = 0;
static std::vector<int> g_pos_r;

static CSpMat g_Ac;
static std::unique_ptr<CSolver> g_luc;
static int g_nc = 0;
static int g_statusc = 0;
static int g_nnz_c = 0;
static std::vector<int> g_pos;

extern "C" {

int slu_factorize(int n, int nnz, const int* indptr, const int* indices, const double* data) {
  if (n <= 0 || nnz < 0 || !indptr || !indices || !data) return 2;
  g_n = n; g_status = 2; g_nnz_r = 0; g_pos_r.clear();
  std::vector<Eigen::Triplet<double>> trips;
  trips.reserve(static_cast<size_t>(nnz));
  for (int j = 0; j < n; ++j)
    for (int k = indptr[j]; k < indptr[j + 1]; ++k)
      if (data[k] != 0.0) trips.emplace_back(indices[k], j, data[k]);
  g_A.resize(n, n);
  g_A.setFromTriplets(trips.begin(), trips.end());
  g_lu = std::make_unique<Solver>();
  g_lu->analyzePattern(g_A);
  g_lu->factorize(g_A);
  if (g_lu->info() != Eigen::Success) { g_status = 1; return g_status; }
  g_status = 0;
  return 0;
}

int slu_analyze_r(int n, int nnz, const int* indptr, const int* indices, const double* data) {
  if (n <= 0 || nnz <= 0 || !indptr || !indices || !data) return 2;
  g_lu.reset(); g_A = SpMat(); g_pos_r.clear();
  g_n = n; g_nnz_r = 0; g_status = 2;
  g_pos_r.assign(static_cast<size_t>(nnz), -1);
  std::vector<Eigen::Triplet<double>> trips;
  trips.reserve(static_cast<size_t>(nnz));
  size_t nonZeroCount = 0;
  for (int j = 0; j < n; ++j)
    for (int k = indptr[j]; k < indptr[j + 1]; ++k)
      if (data[k] != 0.0) { trips.emplace_back(indices[k], j, data[k]); ++nonZeroCount; }
  if (trips.empty()) return 4;
  g_A.resize(n, n);
  g_A.setFromTriplets(trips.begin(), trips.end());
  if (static_cast<int>(g_A.nonZeros()) != static_cast<int>(trips.size())) { g_A = SpMat(); g_pos_r.clear(); return 4; }
  std::unordered_map<uint64_t, int> indexByKey;
  indexByKey.reserve(static_cast<size_t>(g_A.nonZeros()) * 2);
  for (int j = 0; j < n; ++j) {
    const int base = static_cast<int>(g_A.outerIndexPtr()[j]);
    int offset = 0;
    for (SpMat::InnerIterator it(g_A, j); it; ++it, ++offset)
      indexByKey.emplace((static_cast<uint64_t>(j) << 32) | static_cast<uint32_t>(it.row()), base + offset);
  }
  size_t t = 0;
  for (int j = 0; j < n; ++j)
    for (int k = indptr[j]; k < indptr[j + 1]; ++k) {
      if (data[k] == 0.0) continue;
      const auto found = indexByKey.find((static_cast<uint64_t>(j) << 32) | static_cast<uint32_t>(indices[k]));
      if (found == indexByKey.end()) return 4;
      g_pos_r[static_cast<size_t>(k)] = found->second;
      ++t;
    }
  if (t != nonZeroCount) return 4;
  g_lu = std::make_unique<Solver>();
  g_lu->analyzePattern(g_A);
  g_lu->factorize(g_A);
  if (g_lu->info() != Eigen::Success) { g_lu.reset(); g_pos_r.clear(); g_status = 1; return 1; }
  g_nnz_r = nnz; g_status = 0; return 0;
}

int slu_factor_r(const double* data) {
  if (!data || g_nnz_r <= 0 || !g_lu) return 2;
  if (static_cast<int>(g_pos_r.size()) != g_nnz_r) return 5;
  double* values = g_A.valuePtr();
  if (!values) return 5;
  for (int k = 0; k < g_nnz_r; ++k) {
    const int pos = g_pos_r[static_cast<size_t>(k)];
    if (pos < 0) { if (data[k] != 0.0) { g_status = 5; return 5; } continue; }
    values[pos] = data[k];
  }
  g_lu->factorize(g_A);
  if (g_lu->info() != Eigen::Success) { g_status = 1; return 1; }
  g_status = 0; return 0;
}

int slu_pattern_n_r() { return g_nnz_r > 0 ? g_n : 0; }
int slu_pattern_nnz_r() { return g_nnz_r; }

int slu_solve(const double* b, double* x) {
  if (!b || !x || g_n <= 0 || !g_lu) return 2;
  Eigen::Map<const Eigen::VectorXd> bv(b, g_n);
  Eigen::Map<Eigen::VectorXd> xv(x, g_n);
  xv = g_lu->solve(bv);
  if (g_lu->info() != Eigen::Success) { g_status = 1; return g_status; }
  g_status = 0; return 0;
}

int slu_factor_solve_r(const double* data, const double* b, double* x, double tol_ratio) {
  if (!data || !b || !x || !(tol_ratio > 0.0) || g_n <= 0 || g_nnz_r <= 0 || !g_lu) return 2;
  int rc = slu_factor_r(data);
  if (rc != 0) return rc;
  rc = slu_solve(b, x);
  if (rc != 0) return rc;
  Eigen::Map<const Eigen::VectorXd> bv(b, g_n);
  Eigen::Map<const Eigen::VectorXd> xv(x, g_n);
  if (!xv.allFinite()) { g_status = 1; return 1; }
  const Eigen::VectorXd res = g_A * xv - bv;
  if (!res.allFinite()) { g_status = 1; return 1; }
  const double max_res = res.lpNorm<Eigen::Infinity>();
  const double scale = std::max(1.0, bv.lpNorm<Eigen::Infinity>());
  if (!(max_res <= tol_ratio * scale)) { g_status = 1; return 1; }
  g_status = 0; return 0;
}

int slu_nr_mos_setup(
    int, int, int, const int*, const int*, const int*, const int*,
    const double*, const double*, const double*, const double*,
    const double*, const double*, const double*, const double*, const double*,
    const int*, const int*) {
  return -1;
}

int slu_nr_mos_solve(
    const double*, const double*, const double*, double*, double, int, int, double, double*, int*) {
  return -1;
}

void slu_dispose() { g_lu.reset(); g_A = SpMat(); g_n = 0; g_nnz_r = 0; g_pos_r.clear(); g_status = 0; }
int slu_last_error() { return g_status; }

int slu_factorize_c(int n, int nnz, const int* indptr, const int* indices, const double* data_re, const double* data_im) {
  if (n <= 0 || nnz < 0 || !indptr || !indices || !data_re || !data_im) return 2;
  g_nc = n; g_statusc = 2; g_nnz_c = 0; g_pos.clear();
  std::vector<Eigen::Triplet<std::complex<double>>> trips;
  trips.reserve(static_cast<size_t>(nnz));
  for (int j = 0; j < n; ++j)
    for (int k = indptr[j]; k < indptr[j + 1]; ++k)
      if (data_re[k] != 0.0 || data_im[k] != 0.0) trips.emplace_back(indices[k], j, std::complex<double>(data_re[k], data_im[k]));
  g_Ac.resize(n, n);
  g_Ac.setFromTriplets(trips.begin(), trips.end());
  g_luc = std::make_unique<CSolver>();
  g_luc->analyzePattern(g_Ac);
  g_luc->factorize(g_Ac);
  if (g_luc->info() != Eigen::Success) { g_statusc = 1; return g_statusc; }
  g_statusc = 0; return 0;
}

int slu_analyze_c(int n, int nnz, const int* indptr, const int* indices, const double* data_re, const double* data_im) {
  if (n <= 0 || nnz <= 0 || !indptr || !indices || !data_re || !data_im) return 2;
  g_luc.reset(); g_Ac = CSpMat(); g_pos.clear();
  g_nc = n; g_nnz_c = 0; g_statusc = 2;
  g_pos.assign(static_cast<size_t>(nnz), -1);
  std::vector<Eigen::Triplet<std::complex<double>>> trips;
  trips.reserve(static_cast<size_t>(nnz));
  size_t nz = 0;
  for (int j = 0; j < n; ++j)
    for (int k = indptr[j]; k < indptr[j + 1]; ++k)
      if (data_re[k] != 0.0 || data_im[k] != 0.0) { trips.emplace_back(indices[k], j, std::complex<double>(data_re[k], data_im[k])); ++nz; }
  if (trips.empty()) return 4;
  g_Ac.resize(n, n);
  g_Ac.setFromTriplets(trips.begin(), trips.end());
  if (static_cast<int>(g_Ac.nonZeros()) != static_cast<int>(trips.size())) { g_Ac = CSpMat(); return 4; }
  std::unordered_map<uint64_t, int> indexByKey;
  indexByKey.reserve(static_cast<size_t>(g_Ac.nonZeros()) * 2);
  for (int j = 0; j < n; ++j) {
    const int base = static_cast<int>(g_Ac.outerIndexPtr()[j]);
    int offset = 0;
    for (CSpMat::InnerIterator it(g_Ac, j); it; ++it, ++offset)
      indexByKey.emplace((static_cast<uint64_t>(j) << 32) | static_cast<uint32_t>(it.row()), base + offset);
  }
  size_t t = 0;
  for (int j = 0; j < n; ++j)
    for (int k = indptr[j]; k < indptr[j + 1]; ++k) {
      if (data_re[k] == 0.0 && data_im[k] == 0.0) continue;
      const auto found = indexByKey.find((static_cast<uint64_t>(j) << 32) | static_cast<uint32_t>(indices[k]));
      if (found == indexByKey.end()) return 4;
      g_pos[static_cast<size_t>(k)] = found->second;
      ++t;
    }
  if (t != nz) return 4;
  g_luc = std::make_unique<CSolver>();
  g_luc->analyzePattern(g_Ac);
  g_luc->factorize(g_Ac);
  if (g_luc->info() != Eigen::Success) { g_luc.reset(); g_pos.clear(); g_statusc = 1; return 1; }
  g_nnz_c = nnz; g_statusc = 0; return 0;
}

int slu_factor_c(const double* data_re, const double* data_im) {
  if (!data_re || !data_im || g_nnz_c <= 0 || !g_luc) return 2;
  if (static_cast<int>(g_pos.size()) != g_nnz_c) return 5;
  std::complex<double>* values = g_Ac.valuePtr();
  if (!values) return 5;
  for (int k = 0; k < g_nnz_c; ++k) {
    const int pos = g_pos[static_cast<size_t>(k)];
    if (pos < 0) { if (data_re[k] != 0.0 || data_im[k] != 0.0) { g_statusc = 5; return 5; } continue; }
    values[pos] = std::complex<double>(data_re[k], data_im[k]);
  }
  g_luc->factorize(g_Ac);
  if (g_luc->info() != Eigen::Success) { g_statusc = 1; return 1; }
  g_statusc = 0; return 0;
}

int slu_pattern_n_c() { return g_nnz_c > 0 ? g_nc : 0; }
int slu_pattern_nnz_c() { return g_nnz_c; }

int slu_solve_c(const double* b_re, const double* b_im, double* x_re, double* x_im) {
  if (!b_re || !b_im || !x_re || !x_im || g_nc <= 0 || !g_luc) return 2;
  Eigen::VectorXcd b(g_nc);
  for (int i = 0; i < g_nc; ++i) b[i] = std::complex<double>(b_re[i], b_im[i]);
  Eigen::VectorXcd x = g_luc->solve(b);
  if (g_luc->info() != Eigen::Success) { g_statusc = 1; return g_statusc; }
  for (int i = 0; i < g_nc; ++i) { x_re[i] = x[i].real(); x_im[i] = x[i].imag(); }
  g_statusc = 0; return 0;
}

void slu_dispose_c() { g_luc.reset(); g_Ac = CSpMat(); g_nc = 0; g_nnz_c = 0; g_pos.clear(); g_statusc = 0; }
int slu_last_error_c() { return g_statusc; }

int slu_has_simd128() {
#ifdef __wasm_simd128__
  return 1;
#else
  return 0;
#endif
}

int slu_backend_id() { return 1; } // 1 = Eigen SparseLU

int slu_solve_batch(int nrhs, const double* B, double* X) {
  if (nrhs <= 0 || !B || !X || g_n <= 0 || !g_lu) return 2;
  Eigen::Map<const Eigen::MatrixXd> Bm(B, g_n, nrhs);
  Eigen::Map<Eigen::MatrixXd> Xm(X, g_n, nrhs);
  Xm = g_lu->solve(Bm);
  if (g_lu->info() != Eigen::Success) { g_status = 1; return g_status; }
  g_status = 0; return 0;
}

int slu_solve_batch_c(int nrhs, const double* b_re, const double* b_im, double* x_re, double* x_im) {
  if (nrhs <= 0 || !b_re || !b_im || !x_re || !x_im || g_nc <= 0 || !g_luc) return 2;
  Eigen::MatrixXcd Bm(g_nc, nrhs);
  for (int j = 0; j < nrhs; ++j)
    for (int i = 0; i < g_nc; ++i) {
      const int idx = j * g_nc + i;
      Bm(i, j) = std::complex<double>(b_re[idx], b_im[idx]);
    }
  Eigen::MatrixXcd Xm = g_luc->solve(Bm);
  if (g_luc->info() != Eigen::Success) { g_statusc = 1; return g_statusc; }
  for (int j = 0; j < nrhs; ++j)
    for (int i = 0; i < g_nc; ++i) {
      const int idx = j * g_nc + i;
      x_re[idx] = Xm(i, j).real();
      x_im[idx] = Xm(i, j).imag();
    }
  g_statusc = 0; return 0;
}

} // extern "C"

#endif
