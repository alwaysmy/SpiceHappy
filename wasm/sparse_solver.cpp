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

static void nr_semi_clear_trial();

static void nr_mos_clear_trial() {
  g_nr_mos.has_trial_vm = false;
  nr_semi_clear_trial();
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
  nr_semi_clear_trial();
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

// ---------------------------------------------------------------------------
// Phase 5B-2B: Unified zero-copy WASM resident NR kernel for Diode + BJT + Level-1 MOS
// (including SPICE3 Diode/BJT depletion + transit-time junction capacitances)
// ---------------------------------------------------------------------------
struct NrSemiState {
  bool ready = false;
  uint32_t pattern_epoch = 0;
  uint32_t cap_epoch = 0;
  uint32_t last_cap_epoch = 0;
  double last_alpha = -1.0;
  double last_a1 = 0.0;
  double last_a2 = 0.0;
  double last_b1 = 0.0;
  int n_nodes = 0;
  int n_size = 0;
  int n_diodes = 0;
  int n_bjts = 0;
  int n_mos = 0;
  bool d_has_any_cap = false;
  bool b_has_any_cap = false;
  bool m_has_any_cap = false;
  bool has_any_cap = false;
  bool m_has_any_gamma = false;

  // Diodes
  std::vector<int> d_a, d_c;
  std::vector<int> d_ax_slots; // 4 per diode
  std::vector<double> d_isat, d_nvt, d_vcrit, d_bv, d_ibv, d_vcrit_bv;
  std::vector<uint8_t> d_has_cap;
  std::vector<double> d_cjo, d_vj, d_mj, d_fc, d_tt;
  std::vector<double> d_fcpb, d_f1, d_qfcpb, d_f2, d_f3;

  // BJTs (Gummel-Poon)
  std::vector<int> b_c, b_b, b_e;
  std::vector<int> b_ax_slots; // 9 per BJT
  std::vector<double> b_pol, b_isat, b_bf, b_br, b_vtf, b_vtr, b_vcrit;
  std::vector<double> b_vaf, b_var_early, b_ikf, b_ikr, b_ise, b_vte, b_isc, b_vtc;
  std::vector<uint8_t> b_has_cap;
  std::vector<double> b_cje, b_vje, b_mje, b_cjc, b_vjc, b_mjc, b_fc;
  std::vector<double> b_tf, b_tr, b_itf, b_vtf_cap, b_xtf;
  std::vector<double> b_be_fcpb, b_be_f1, b_be_qfcpb, b_be_f2, b_be_f3;
  std::vector<double> b_bc_fcpb, b_bc_f1, b_bc_qfcpb, b_bc_f2, b_bc_f3;

  // Level-1 MOSFETs (including SPICE3 Meyer + overlap + body-diode depletion dynamic caps)
  std::vector<int> m_d, m_g, m_s, m_b;
  std::vector<int> m_ax_slots; // 16 per MOS
  std::vector<double> m_pol, m_vto0, m_beta, m_lam, m_gamma, m_phi, m_sqrt_phi, m_isat, m_vt, m_vcrit;
  std::vector<uint8_t> m_has_bd, m_has_bs, m_has_cap;
  std::vector<double> m_oxide_cap, m_cgs_ovl, m_cgd_ovl, m_cgb_ovl, m_czbd, m_czbs, m_pb, m_mj, m_fc;
  std::vector<double> m_fcpb, m_f1, m_f2, m_f3;

  // Diagonal slots
  std::vector<int> diag_ax_slots;

  // Resident step matrix & scratch
  std::vector<double> step_ax;
  std::vector<double> work_z;
  std::vector<double> prev_x;
  bool step_ax_loaded = false;
  bool has_state = false;
  bool has_trial = false;

  // Resident junction voltage states
  std::vector<double> state_vd, trial_vd, nxt_vd;
  std::vector<double> state_vb, trial_vb, nxt_vb;
  std::vector<double> state_vm, trial_vm, nxt_vm;

  // Resident Diode/BJT/MOSFET cap history (committed on accepted step only)
  std::vector<double> d_q_prev, d_q_prev2, d_i_prev;
  std::vector<double> b_qbe_prev, b_qbe_prev2, b_ibe_prev;
  std::vector<double> b_qbc_prev, b_qbc_prev2, b_ibc_prev;
  std::vector<double> m_qbd_prev, m_qbd_prev2, m_ibd_prev;
  std::vector<double> m_qbs_prev, m_qbs_prev2, m_ibs_prev;
  std::vector<double> m_cgs_prev, m_cgd_prev, m_cgb_prev;
  std::vector<double> m_igs_prev, m_igd_prev, m_igb_prev;
  std::vector<double> m_vgs_prev, m_vgd_prev, m_vgb_prev;
  std::vector<double> m_dqgs_prev, m_dqgd_prev, m_dqgb_prev;

  // Scratch buffers for atomic commit validation
  std::vector<double> tmp_d_q, tmp_d_i;
  std::vector<double> tmp_b_qbe, tmp_b_qbc, tmp_b_ibe, tmp_b_ibc;
  std::vector<double> tmp_m_qbd, tmp_m_ibd, tmp_m_qbs, tmp_m_ibs;
  std::vector<double> tmp_m_cgs, tmp_m_cgd, tmp_m_cgb;
  std::vector<double> tmp_m_igs, tmp_m_igd, tmp_m_igb;
  std::vector<double> tmp_m_vgs, tmp_m_vgd, tmp_m_vgb;
  std::vector<double> tmp_m_dqgs, tmp_m_dqgd, tmp_m_dqgb;
  double trial_alpha = 0.0;
  double trial_a1 = 0.0;
  double trial_a2 = 0.0;
  double trial_b1 = 0.0;

  // Per-device bypass & incremental stamp caches
  std::vector<uint8_t> d_cache_valid;
  std::vector<double> d_cache_v;     // n_diodes
  std::vector<double> d_cache_stamp; // 2 * n_diodes: gd, ieq

  std::vector<uint8_t> b_cache_valid;
  std::vector<double> b_cache_v;     // 2 * n_bjts
  std::vector<double> b_cache_stamp; // 8 * n_bjts: gbe, gbc, gm, gmr, ieqBe, ieqBc, ieqCe, gbeBc

  std::vector<uint8_t> m_cache_valid;
  std::vector<double> m_cache_v;     // 5 * n_mos
  std::vector<double> m_cache_stamp; // 14 * n_mos: gm,gds,gmb,ieq,gbd,ieqBd,gbs,ieqBs,gGs,ieqGs,gGd,ieqGd,gGb,ieqGb
  std::vector<double> m_cache_vov;
  std::vector<double> m_cache_idd;
};

static NrSemiState g_nr_semi;

static void nr_semi_clear_trial() {
  g_nr_semi.has_trial = false;
}

static inline void nr_eval_mos_meyer(
    double vgs, double vds, double von, double phi, double cox,
    double& cgs_out, double& cgd_out, double& cgb_out) {
  if (cox <= 0.0) { cgs_out = 0.0; cgd_out = 0.0; cgb_out = 0.0; return; }
  const double vgst = vgs - von;
  if (vgst <= -phi) { cgs_out = 0.0; cgd_out = 0.0; cgb_out = cox; return; }
  if (vgst <= -0.5 * phi) { cgs_out = 0.0; cgd_out = 0.0; cgb_out = (-vgst / phi) * cox; return; }
  if (vgst <= 0.0) {
    cgs_out = (2.0 / 3.0) * cox * (1.0 + (2.0 * vgst) / phi);
    cgd_out = 0.0;
    cgb_out = (-vgst / phi) * cox;
    return;
  }
  const double vdsat = vgst;
  if (vds >= vdsat) { cgs_out = (2.0 / 3.0) * cox; cgd_out = 0.0; cgb_out = 0.0; return; }
  const double vddif = 2.0 * vdsat - vds;
  const double vddif1 = vdsat - vds;
  const double vddif2 = vddif * vddif;
  cgs_out = (2.0 / 3.0) * cox * (1.0 - (vddif1 * vddif1) / vddif2);
  cgd_out = (2.0 / 3.0) * cox * (1.0 - (vdsat * vdsat) / vddif2);
  cgb_out = 0.0;
}

static inline void nr_eval_mos_junc(
    double v, double cz, double pb, double mj, double fcpb, double f1, double f2, double f3,
    double& cap_out, double& q_out) {
  if (cz <= 0.0) { cap_out = 0.0; q_out = 0.0; return; }
  if (v < fcpb) {
    const double arg = std::max(1e-6, 1.0 - v / pb);
    const double sarg = std::pow(arg, -mj);
    cap_out = cz * sarg;
    q_out = std::fabs(1.0 - mj) > 1e-6
      ? (cz * pb * (1.0 - arg * sarg)) / (1.0 - mj)
      : -cz * pb * std::log(arg);
    return;
  }
  cap_out = (cz / f2) * (f3 + (mj * v) / pb);
  q_out = cz * f1 + (cz / f2) * (f3 * (v - fcpb) + (0.5 * mj * (v * v - fcpb * fcpb)) / pb);
}

struct MosCapEval {
  double cgs, cgd, cgb, cbd, cbs, qbd, qbs;
};

static inline MosCapEval nr_eval_mos_caps(int m, double vgs, double vds, double vsb, double vbd, double vbs) {
  MosCapEval out{0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0};
  if (g_nr_semi.m_has_cap[m] == 0) return out;
  double cgsI = 0.0, cgdI = 0.0, cgbI = 0.0;
  const double oxideCap = g_nr_semi.m_oxide_cap[m];
  if (oxideCap > 0.0) {
    const double gam = g_nr_semi.m_gamma[m];
    const double phi = g_nr_semi.m_phi[m];
    auto eval_von = [&](double vsbEff) -> double {
      if (gam <= 0.0 || vsbEff == 0.0) return g_nr_semi.m_vto0[m];
      const double arg = std::max(0.01, phi + vsbEff);
      return g_nr_semi.m_vto0[m] + gam * (std::sqrt(arg) - g_nr_semi.m_sqrt_phi[m]);
    };
    if (vds >= 0.0) {
      nr_eval_mos_meyer(vgs, vds, eval_von(vsb), phi, oxideCap, cgsI, cgdI, cgbI);
    } else {
      double effGs = 0.0, effGd = 0.0, effGb = 0.0;
      nr_eval_mos_meyer(vgs - vds, -vds, eval_von(vsb + vds), phi, oxideCap, effGs, effGd, effGb);
      cgsI = effGd;
      cgdI = effGs;
      cgbI = effGb;
    }
  }
  nr_eval_mos_junc(vbd, g_nr_semi.m_czbd[m], g_nr_semi.m_pb[m], g_nr_semi.m_mj[m],
      g_nr_semi.m_fcpb[m], g_nr_semi.m_f1[m], g_nr_semi.m_f2[m], g_nr_semi.m_f3[m], out.cbd, out.qbd);
  nr_eval_mos_junc(vbs, g_nr_semi.m_czbs[m], g_nr_semi.m_pb[m], g_nr_semi.m_mj[m],
      g_nr_semi.m_fcpb[m], g_nr_semi.m_f1[m], g_nr_semi.m_f2[m], g_nr_semi.m_f3[m], out.cbs, out.qbs);
  out.cgs = cgsI + g_nr_semi.m_cgs_ovl[m];
  out.cgd = cgdI + g_nr_semi.m_cgd_ovl[m];
  out.cgb = cgbI + g_nr_semi.m_cgb_ovl[m];
  return out;
}

static inline double nr_limit_diode(double vnew, double vold, double nvt, double vcrit, double bv, double vcrit_bv) {
  double v = nr_pnjlim(vnew, vold, nvt, vcrit);
  if (bv > 0.0 && (v < -bv || vold < -bv)) {
    const double rev_lim = nr_pnjlim(-(v + bv), -(vold + bv), nvt, vcrit_bv);
    v = -bv - rev_lim;
  }
  if (v > 50.0) v = 50.0;
  else if (v < -1e4) v = -1e4;
  return v;
}

static inline void nr_precompute_depl(
    double cz, double vj, double mj, double fc,
    double& fcpb, double& f1, double& qfcpb, double& f2, double& f3) {
  if (cz <= 0.0) {
    fcpb = 0.0; f1 = 0.0; qfcpb = 0.0; f2 = 0.0; f3 = 0.0;
    return;
  }
  fcpb = fc * vj;
  f1 = std::pow(1.0 - fc, -1.0 - mj);
  qfcpb = (std::fabs(1.0 - mj) < 1e-6)
    ? (-cz * vj * std::log(1.0 - fc))
    : ((cz * vj / (1.0 - mj)) * (1.0 - std::pow(1.0 - fc, 1.0 - mj)));
  f2 = 1.0 - fc * (1.0 + mj);
  f3 = mj / vj;
}

static inline void nr_eval_depl(
    double v, double cz, double vj, double mj,
    double fcpb, double f1, double qfcpb, double f2, double f3,
    double& q_out, double& cap_out) {
  if (cz <= 0.0) { q_out = 0.0; cap_out = 0.0; return; }
  if (v < fcpb) {
    double u = 1.0 - v / vj;
    if (u < 1e-6) u = 1e-6;
    cap_out = cz * std::pow(u, -mj);
    q_out = (std::fabs(1.0 - mj) < 1e-6)
      ? (-cz * vj * std::log(u))
      : ((cz * vj / (1.0 - mj)) * (1.0 - std::pow(u, 1.0 - mj)));
  } else {
    const double dv = v - fcpb;
    cap_out = cz * f1 * (f2 + f3 * v);
    q_out = qfcpb + cz * f1 * (f2 * dv + 0.5 * f3 * (v * v - fcpb * fcpb));
  }
}

struct BjtGpEval {
  double ibe, ibc, iCe;
  double gbe, gbc, gm, gmr;
  double ifwd, irev, gmfRaw, gmrRaw;
};

static inline BjtGpEval nr_eval_bjt_gp(
    int q, double vbe, double vbc, double E_MAX, double E_MIN) {
  const double vtf = g_nr_semi.b_vtf[q];
  const double vtr = g_nr_semi.b_vtr[q];
  const double eb = vbe / vtf;
  double exb, dexb;
  if (eb > 50.0) { exb = E_MAX * (1.0 + eb - 50.0); dexb = E_MAX; }
  else if (eb < -50.0) { exb = E_MIN; dexb = 0.0; }
  else { exb = std::exp(eb); dexb = exb; }

  const double ec = vbc / vtr;
  double exc, dexc;
  if (ec > 50.0) { exc = E_MAX * (1.0 + ec - 50.0); dexc = E_MAX; }
  else if (ec < -50.0) { exc = E_MIN; dexc = 0.0; }
  else { exc = std::exp(ec); dexc = exc; }

  const double isat = g_nr_semi.b_isat[q];
  const double ifwd = isat * (exb - 1.0);
  const double irev = isat * (exc - 1.0);
  const double gmfRaw = (isat / vtf) * dexb;
  const double gmrRaw = (isat / vtr) * dexc;

  double iben = 0.0, gben = 0.0;
  const double ise = g_nr_semi.b_ise[q];
  if (ise > 0.0) {
    const double vte = g_nr_semi.b_vte[q];
    const double ebn = vbe / vte;
    double exbn, dexbn;
    if (ebn > 50.0) { exbn = E_MAX * (1.0 + ebn - 50.0); dexbn = E_MAX; }
    else if (ebn < -50.0) { exbn = E_MIN; dexbn = 0.0; }
    else { exbn = std::exp(ebn); dexbn = exbn; }
    iben = ise * (exbn - 1.0);
    gben = (ise / vte) * dexbn;
  }
  double ibcn = 0.0, gbcn = 0.0;
  const double isc = g_nr_semi.b_isc[q];
  if (isc > 0.0) {
    const double vtc = g_nr_semi.b_vtc[q];
    const double ecn = vbc / vtc;
    double excn, dexcn;
    if (ecn > 50.0) { excn = E_MAX * (1.0 + ecn - 50.0); dexcn = E_MAX; }
    else if (ecn < -50.0) { excn = E_MIN; dexcn = 0.0; }
    else { excn = std::exp(ecn); dexcn = excn; }
    ibcn = isc * (excn - 1.0);
    gbcn = (isc / vtc) * dexcn;
  }

  const double bf = g_nr_semi.b_bf[q];
  const double br = g_nr_semi.b_br[q];
  const double ibe = ifwd / bf + iben + 1e-12 * vbe;
  const double ibc = irev / br + ibcn + 1e-12 * vbc;
  const double gbe = gmfRaw / bf + gben + 1e-12;
  const double gbc = gmrRaw / br + gbcn + 1e-12;
  const double iBaseCe = isat * (exb - exc);

  const double vaf = g_nr_semi.b_vaf[q];
  const double varE = g_nr_semi.b_var_early[q];
  const double ikf = g_nr_semi.b_ikf[q];
  const double ikr = g_nr_semi.b_ikr[q];
  if (vaf <= 0.0 && varE <= 0.0 && ikf <= 0.0 && ikr <= 0.0) {
    return { ibe, ibc, iBaseCe, gbe, gbc, gmfRaw, gmrRaw, ifwd, irev, gmfRaw, gmrRaw };
  }

  const double invVaf = vaf > 0.0 ? (1.0 / vaf) : 0.0;
  const double invVar = varE > 0.0 ? (1.0 / varE) : 0.0;
  const double q1DenomRaw = 1.0 - vbc * invVaf - vbe * invVar;
  const bool q1Clamped = q1DenomRaw <= 0.1;
  const double q1Denom = q1Clamped ? 0.1 : q1DenomRaw;
  const double q1 = 1.0 / q1Denom;
  const double dq1Dvbe = (!q1Clamped && invVar > 0.0) ? (q1 * q1 * invVar) : 0.0;
  const double dq1Dvbc = (!q1Clamped && invVaf > 0.0) ? (q1 * q1 * invVaf) : 0.0;

  double qb, dqbDvbe, dqbDvbc;
  if (ikf > 0.0 || ikr > 0.0) {
    const double q2 = (ikf > 0.0 ? ifwd / ikf : 0.0) + (ikr > 0.0 ? irev / ikr : 0.0);
    const double dq2Dvbe = ikf > 0.0 ? (gmfRaw / ikf) : 0.0;
    const double dq2Dvbc = ikr > 0.0 ? (gmrRaw / ikr) : 0.0;
    const double arg = 1.0 + 4.0 * q2;
    const double sqarg = arg > 1e-12 ? std::sqrt(arg) : 1e-6;
    const double dsqDq2 = arg > 1e-12 ? (2.0 / sqarg) : 0.0;
    qb = 0.5 * q1 * (1.0 + sqarg);
    dqbDvbe = 0.5 * (dq1Dvbe * (1.0 + sqarg) + q1 * dsqDq2 * dq2Dvbe);
    dqbDvbc = 0.5 * (dq1Dvbc * (1.0 + sqarg) + q1 * dsqDq2 * dq2Dvbc);
  } else {
    qb = q1;
    dqbDvbe = dq1Dvbe;
    dqbDvbc = dq1Dvbc;
  }

  const double invQb = 1.0 / qb;
  const double invQb2 = invQb * invQb;
  const double iCe = iBaseCe * invQb;
  const double gm = (gmfRaw * qb - iBaseCe * dqbDvbe) * invQb2;
  const double gmr = (gmrRaw * qb + iBaseCe * dqbDvbc) * invQb2;
  return { ibe, ibc, iCe, gbe, gbc, gm, gmr, ifwd, irev, gmfRaw, gmrRaw };
}

static inline double nr_exp_lin(double arg, double max_arg, double e_max, double e_min) {
  if (arg > max_arg) return e_max * (1.0 + arg - max_arg);
  if (arg < -max_arg) return e_min;
  return std::exp(arg);
}

static inline void nr_eval_bjt_cap(
    int q, double vbe, double vbc, double ifwd, double irev, double gmf, double gmr,
    double& qbe_out, double& cbe_out, double& cbe_bc_out, double& qbc_out, double& cbc_out) {
  double depBeQ = 0.0, depBeC = 0.0;
  if (g_nr_semi.b_cje[q] > 0.0) {
    nr_eval_depl(
      vbe, g_nr_semi.b_cje[q], g_nr_semi.b_vje[q], g_nr_semi.b_mje[q],
      g_nr_semi.b_be_fcpb[q], g_nr_semi.b_be_f1[q], g_nr_semi.b_be_qfcpb[q],
      g_nr_semi.b_be_f2[q], g_nr_semi.b_be_f3[q], depBeQ, depBeC);
  }
  double depBcQ = 0.0, depBcC = 0.0;
  if (g_nr_semi.b_cjc[q] > 0.0) {
    nr_eval_depl(
      vbc, g_nr_semi.b_cjc[q], g_nr_semi.b_vjc[q], g_nr_semi.b_mjc[q],
      g_nr_semi.b_bc_fcpb[q], g_nr_semi.b_bc_f1[q], g_nr_semi.b_bc_qfcpb[q],
      g_nr_semi.b_bc_f2[q], g_nr_semi.b_bc_f3[q], depBcQ, depBcC);
  }
  const double tf = g_nr_semi.b_tf[q];
  double tfEff = tf;
  double cbeDiff = tf * gmf;
  double cbeBc = 0.0;
  const double xtf = g_nr_semi.b_xtf[q];
  if (tf > 0.0 && xtf > 0.0 && ifwd > 0.0) {
    const double vtfCap = g_nr_semi.b_vtf_cap[q];
    const double rawExpArg = vtfCap > 0.0 ? (vbc / (1.44 * vtfCap)) : 0.0;
    const double expArg = vtfCap > 0.0 ? std::max(-50.0, std::min(40.0, rawExpArg)) : 0.0;
    const double argtf = xtf * std::exp(expArg);
    const double itf = g_nr_semi.b_itf[q];
    const double ratio = itf > 0.0 ? (ifwd / (ifwd + itf)) : 1.0;
    const double temp = argtf * ratio * ratio;
    tfEff = tf * (1.0 + temp);
    const double dTempDif = itf > 0.0 ? ((2.0 * argtf * ratio * itf) / ((ifwd + itf) * (ifwd + itf))) : 0.0;
    cbeDiff = (tfEff + tf * ifwd * dTempDif) * gmf;
    if (vtfCap > 0.0 && rawExpArg > -50.0 && rawExpArg < 40.0) {
      cbeBc = (tf * ifwd * temp) / (1.44 * vtfCap);
    }
  }
  qbe_out = tfEff * ifwd + depBeQ;
  cbe_out = cbeDiff + depBeC;
  cbe_bc_out = cbeBc;
  qbc_out = g_nr_semi.b_tr[q] * irev + depBcQ;
  cbc_out = g_nr_semi.b_tr[q] * gmr + depBcC;
}

static int nr_semi_load_step_ax(const double* step_data) {
  g_nr_semi.step_ax_loaded = false;
  if (static_cast<int>(g_kr.pos_map.size()) != g_nnz_r) return -2;
  const size_t ax_len = g_kr.Ax.size();
  if (g_nr_semi.step_ax.size() != ax_len) g_nr_semi.step_ax.resize(ax_len);
  double* step_ax = g_nr_semi.step_ax.data();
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
  g_nr_semi.step_ax_loaded = true;
  return 0;
}

int slu_nr_semi_setup(
    int n_nodes, int n_size, int n_diodes, int n_bjts, int n_mos,
    const int* d_int, const double* d_dbl,
    const int* b_int, const double* b_dbl,
    const int* m_int, const double* m_dbl,
    const int* diag_slots) {
  if (n_nodes <= 0 || n_size <= 0 || n_nodes > n_size || n_size != g_n || !g_sym_r || g_nnz_r <= 0) return 2;
  if (static_cast<int>(g_kr.pos_map.size()) != g_nnz_r) return 2;
  if (n_diodes < 0 || n_bjts < 0 || n_mos < 0 || (n_diodes + n_bjts + n_mos) <= 0 || !diag_slots) return 2;
  if (n_diodes > 0 && (!d_int || !d_dbl)) return 2;
  if (n_bjts > 0 && (!b_int || !b_dbl)) return 2;
  if (n_mos > 0 && (!m_int || !m_dbl)) return 2;

  const size_t nd = static_cast<size_t>(n_diodes);
  std::vector<int> d_a(nd), d_c(nd), d_ax_slots(nd * 4, -1);
  std::vector<double> d_isat(nd), d_nvt(nd), d_vcrit(nd), d_bv(nd), d_ibv(nd), d_vcrit_bv(nd);
  std::vector<uint8_t> d_has_cap(nd, 0);
  std::vector<double> d_cjo(nd), d_vj(nd), d_mj(nd), d_fc(nd), d_tt(nd);
  std::vector<double> d_fcpb(nd), d_f1(nd), d_qfcpb(nd), d_f2(nd), d_f3(nd);
  bool d_has_any_cap = false;
  for (int i = 0; i < n_diodes; ++i) {
    const int* di = d_int + i * 6;
    const double* dd = d_dbl + i * 12;
    if (di[0] < -1 || di[0] >= n_nodes || di[1] < -1 || di[1] >= n_nodes) return 2;
    if (!std::isfinite(dd[0]) || dd[0] < 0.0 ||
        !std::isfinite(dd[1]) || dd[1] <= 0.0 ||
        !std::isfinite(dd[2]) ||
        !std::isfinite(dd[3]) || dd[3] < 0.0 ||
        !std::isfinite(dd[4]) || dd[4] < 0.0 ||
        !std::isfinite(dd[5]) ||
        !std::isfinite(dd[6])) return 2;
    const bool hcap = dd[6] > 0.5;
    if (hcap) {
      if (!std::isfinite(dd[7]) || dd[7] < 0.0 ||
          !std::isfinite(dd[8]) || (dd[7] > 0.0 && dd[8] <= 0.0) ||
          !std::isfinite(dd[9]) ||
          !std::isfinite(dd[10]) || (dd[7] > 0.0 && (dd[10] <= 0.0 || dd[10] >= 1.0)) ||
          !std::isfinite(dd[11]) || dd[11] < 0.0) return 2;
      d_has_any_cap = true;
    }
    d_a[i] = di[0]; d_c[i] = di[1];
    for (int k = 0; k < 4; ++k) {
      const int csc_pos = di[2 + k];
      if (csc_pos < -1 || csc_pos >= g_nnz_r) return 2;
      if (csc_pos >= 0) {
        const int ax_pos = g_kr.pos_map[static_cast<size_t>(csc_pos)];
        if (ax_pos < 0) return 5;
        d_ax_slots[static_cast<size_t>(i) * 4 + k] = ax_pos;
      }
    }
    d_isat[i] = dd[0]; d_nvt[i] = dd[1]; d_vcrit[i] = dd[2];
    d_bv[i] = dd[3]; d_ibv[i] = dd[4]; d_vcrit_bv[i] = dd[5];
    d_has_cap[i] = hcap ? 1 : 0;
    d_cjo[i] = hcap ? dd[7] : 0.0;
    d_vj[i] = hcap ? dd[8] : 0.7;
    d_mj[i] = hcap ? dd[9] : 0.5;
    d_fc[i] = hcap ? dd[10] : 0.5;
    d_tt[i] = hcap ? dd[11] : 0.0;
    nr_precompute_depl(d_cjo[i], d_vj[i], d_mj[i], d_fc[i], d_fcpb[i], d_f1[i], d_qfcpb[i], d_f2[i], d_f3[i]);
  }

  const size_t nb = static_cast<size_t>(n_bjts);
  std::vector<int> b_c(nb), b_b(nb), b_e(nb), b_ax_slots(nb * 9, -1);
  std::vector<double> b_pol(nb), b_isat(nb), b_bf(nb), b_br(nb), b_vtf(nb), b_vtr(nb), b_vcrit(nb);
  std::vector<double> b_vaf(nb), b_var_early(nb), b_ikf(nb), b_ikr(nb), b_ise(nb), b_vte(nb), b_isc(nb), b_vtc(nb);
  std::vector<uint8_t> b_has_cap(nb, 0);
  std::vector<double> b_cje(nb), b_vje(nb), b_mje(nb), b_cjc(nb), b_vjc(nb), b_mjc(nb), b_fc(nb);
  std::vector<double> b_tf(nb), b_tr(nb), b_itf(nb), b_vtf_cap(nb), b_xtf(nb);
  std::vector<double> b_be_fcpb(nb), b_be_f1(nb), b_be_qfcpb(nb), b_be_f2(nb), b_be_f3(nb);
  std::vector<double> b_bc_fcpb(nb), b_bc_f1(nb), b_bc_qfcpb(nb), b_bc_f2(nb), b_bc_f3(nb);
  bool b_has_any_cap = false;
  for (int i = 0; i < n_bjts; ++i) {
    const int* bi = b_int + i * 12;
    const double* bd = b_dbl + i * 28;
    if (bi[0] < -1 || bi[0] >= n_nodes || bi[1] < -1 || bi[1] >= n_nodes || bi[2] < -1 || bi[2] >= n_nodes) return 2;
    if ((bd[0] != 1.0 && bd[0] != -1.0) ||
        !std::isfinite(bd[1]) || bd[1] < 0.0 ||
        !std::isfinite(bd[2]) || bd[2] <= 0.0 ||
        !std::isfinite(bd[3]) || bd[3] <= 0.0 ||
        !std::isfinite(bd[4]) || bd[4] <= 0.0 ||
        !std::isfinite(bd[5]) || bd[5] <= 0.0 ||
        !std::isfinite(bd[6]) ||
        !std::isfinite(bd[7]) || bd[7] < 0.0 ||
        !std::isfinite(bd[8]) || bd[8] < 0.0 ||
        !std::isfinite(bd[9]) || bd[9] < 0.0 ||
        !std::isfinite(bd[10]) || bd[10] < 0.0 ||
        !std::isfinite(bd[11]) || bd[11] < 0.0 ||
        !std::isfinite(bd[12]) || (bd[11] > 0.0 && bd[12] <= 0.0) ||
        !std::isfinite(bd[13]) || bd[13] < 0.0 ||
        !std::isfinite(bd[14]) || (bd[13] > 0.0 && bd[14] <= 0.0) ||
        !std::isfinite(bd[15])) return 2;
    const bool hcap = bd[15] > 0.5;
    if (hcap) {
      if (!std::isfinite(bd[16]) || bd[16] < 0.0 ||
          !std::isfinite(bd[17]) || (bd[16] > 0.0 && bd[17] <= 0.0) ||
          !std::isfinite(bd[18]) ||
          !std::isfinite(bd[19]) || bd[19] < 0.0 ||
          !std::isfinite(bd[20]) || (bd[19] > 0.0 && bd[20] <= 0.0) ||
          !std::isfinite(bd[21]) ||
          !std::isfinite(bd[22]) || ((bd[16] > 0.0 || bd[19] > 0.0) && (bd[22] <= 0.0 || bd[22] >= 1.0)) ||
          !std::isfinite(bd[23]) || bd[23] < 0.0 ||
          !std::isfinite(bd[24]) || bd[24] < 0.0 ||
          !std::isfinite(bd[25]) || bd[25] < 0.0 ||
          !std::isfinite(bd[26]) || bd[26] < 0.0 ||
          !std::isfinite(bd[27]) || bd[27] < 0.0) return 2;
      b_has_any_cap = true;
    }
    b_c[i] = bi[0]; b_b[i] = bi[1]; b_e[i] = bi[2];
    for (int k = 0; k < 9; ++k) {
      const int csc_pos = bi[3 + k];
      if (csc_pos < -1 || csc_pos >= g_nnz_r) return 2;
      if (csc_pos >= 0) {
        const int ax_pos = g_kr.pos_map[static_cast<size_t>(csc_pos)];
        if (ax_pos < 0) return 5;
        b_ax_slots[static_cast<size_t>(i) * 9 + k] = ax_pos;
      }
    }
    b_pol[i] = bd[0]; b_isat[i] = bd[1]; b_bf[i] = bd[2]; b_br[i] = bd[3];
    b_vtf[i] = bd[4]; b_vtr[i] = bd[5]; b_vcrit[i] = bd[6];
    b_vaf[i] = bd[7]; b_var_early[i] = bd[8]; b_ikf[i] = bd[9]; b_ikr[i] = bd[10];
    b_ise[i] = bd[11]; b_vte[i] = bd[12]; b_isc[i] = bd[13]; b_vtc[i] = bd[14];
    b_has_cap[i] = hcap ? 1 : 0;
    b_cje[i] = hcap ? bd[16] : 0.0; b_vje[i] = hcap ? bd[17] : 0.75; b_mje[i] = hcap ? bd[18] : 0.33;
    b_cjc[i] = hcap ? bd[19] : 0.0; b_vjc[i] = hcap ? bd[20] : 0.75; b_mjc[i] = hcap ? bd[21] : 0.33;
    b_fc[i] = hcap ? bd[22] : 0.5;
    b_tf[i] = hcap ? bd[23] : 0.0; b_tr[i] = hcap ? bd[24] : 0.0;
    b_itf[i] = hcap ? bd[25] : 0.0; b_vtf_cap[i] = hcap ? bd[26] : 0.0; b_xtf[i] = hcap ? bd[27] : 0.0;
    nr_precompute_depl(b_cje[i], b_vje[i], b_mje[i], b_fc[i], b_be_fcpb[i], b_be_f1[i], b_be_qfcpb[i], b_be_f2[i], b_be_f3[i]);
    nr_precompute_depl(b_cjc[i], b_vjc[i], b_mjc[i], b_fc[i], b_bc_fcpb[i], b_bc_f1[i], b_bc_qfcpb[i], b_bc_f2[i], b_bc_f3[i]);
  }

  const size_t nm = static_cast<size_t>(n_mos);
  std::vector<int> m_d(nm), m_g(nm), m_s(nm), m_b(nm), m_ax_slots(nm * 16, -1);
  std::vector<double> m_pol(nm), m_vto0(nm), m_beta(nm), m_lam(nm), m_gamma(nm), m_phi(nm), m_sqrt_phi(nm), m_isat(nm), m_vt(nm), m_vcrit(nm);
  std::vector<uint8_t> m_has_bd(nm, 0), m_has_bs(nm, 0), m_has_cap(nm, 0);
  std::vector<double> m_oxide_cap(nm, 0.0), m_cgs_ovl(nm, 0.0), m_cgd_ovl(nm, 0.0), m_cgb_ovl(nm, 0.0);
  std::vector<double> m_czbd(nm, 0.0), m_czbs(nm, 0.0), m_pb(nm, 0.8), m_mj(nm, 0.5), m_fc(nm, 0.5);
  std::vector<double> m_fcpb(nm, 0.4), m_f1(nm, 0.0), m_f2(nm, 1.0), m_f3(nm, 0.25);
  bool m_has_any_gamma = false;
  bool m_has_any_cap = false;
  for (int i = 0; i < n_mos; ++i) {
    const int* mi = m_int + i * 20;
    const double* md = m_dbl + i * 20;
    if (mi[0] < -1 || mi[0] >= n_nodes || mi[1] < -1 || mi[1] >= n_nodes ||
        mi[2] < -1 || mi[2] >= n_nodes || mi[3] < -1 || mi[3] >= n_nodes) return 2;
    if ((md[0] != 1.0 && md[0] != -1.0) ||
        !std::isfinite(md[1]) ||
        !std::isfinite(md[2]) || md[2] < 0.0 ||
        !std::isfinite(md[3]) ||
        !std::isfinite(md[4]) || md[4] < 0.0 ||
        !std::isfinite(md[5]) || md[5] <= 0.0 ||
        !std::isfinite(md[6]) || md[6] < 0.0 ||
        !std::isfinite(md[7]) || md[7] <= 0.0 ||
        !std::isfinite(md[8])) return 2;
    const bool hcap = (md[9] != 0.0);
    if (hcap) {
      if (!std::isfinite(md[10]) || md[10] < 0.0 ||
          !std::isfinite(md[11]) || md[11] < 0.0 ||
          !std::isfinite(md[12]) || md[12] < 0.0 ||
          !std::isfinite(md[13]) || md[13] < 0.0 ||
          !std::isfinite(md[14]) || md[14] < 0.0 ||
          !std::isfinite(md[15]) || md[15] < 0.0 ||
          !std::isfinite(md[16]) || md[16] <= 0.0 ||
          !std::isfinite(md[17]) || md[17] < 0.0 || md[17] > 0.99 ||
          !std::isfinite(md[18]) || md[18] <= 0.0 || md[18] >= 1.0) return 2;
      m_has_any_cap = true;
    }
    m_d[i] = mi[0]; m_g[i] = mi[1]; m_s[i] = mi[2]; m_b[i] = mi[3];
    for (int k = 0; k < 16; ++k) {
      const int csc_pos = mi[4 + k];
      if (csc_pos < -1 || csc_pos >= g_nnz_r) return 2;
      if (csc_pos >= 0) {
        const int ax_pos = g_kr.pos_map[static_cast<size_t>(csc_pos)];
        if (ax_pos < 0) return 5;
        m_ax_slots[static_cast<size_t>(i) * 16 + k] = ax_pos;
      }
    }
    m_pol[i] = md[0]; m_vto0[i] = md[1]; m_beta[i] = md[2]; m_lam[i] = md[3];
    m_gamma[i] = md[4]; m_phi[i] = md[5]; m_sqrt_phi[i] = std::sqrt(md[5]);
    m_isat[i] = md[6]; m_vt[i] = md[7]; m_vcrit[i] = md[8];
    if (md[4] > 0.0) m_has_any_gamma = true;
    m_has_bd[i] = (md[6] > 0.0 && mi[3] != mi[0]) ? 1 : 0;
    m_has_bs[i] = (md[6] > 0.0 && mi[3] != mi[2]) ? 1 : 0;
    m_has_cap[i] = hcap ? 1 : 0;
    if (hcap) {
      m_oxide_cap[i] = md[10];
      m_cgs_ovl[i] = md[11];
      m_cgd_ovl[i] = md[12];
      m_cgb_ovl[i] = md[13];
      m_czbd[i] = md[14];
      m_czbs[i] = md[15];
      const double pb = md[16];
      const double mj = md[17];
      const double fc = md[18];
      m_pb[i] = pb;
      m_mj[i] = mj;
      m_fc[i] = fc;
      m_fcpb[i] = fc * pb;
      m_f1[i] = std::fabs(1.0 - mj) > 1e-6
        ? (pb * (1.0 - std::pow(1.0 - fc, 1.0 - mj))) / (1.0 - mj)
        : -pb * std::log(1.0 - fc);
      m_f2[i] = std::pow(1.0 - fc, 1.0 + mj);
      m_f3[i] = 1.0 - fc * (1.0 + mj);
    }
  }

  std::vector<int> diag_ax_slots(static_cast<size_t>(n_nodes), -1);
  for (int i = 0; i < n_nodes; ++i) {
    const int csc_pos = diag_slots[i];
    if (csc_pos < -1 || csc_pos >= g_nnz_r) return 2;
    if (csc_pos >= 0) {
      const int ax_pos = g_kr.pos_map[static_cast<size_t>(csc_pos)];
      if (ax_pos < 0) return 5;
      diag_ax_slots[static_cast<size_t>(i)] = ax_pos;
    }
  }

  nr_mos_clear_trial();
  g_nr_semi.n_nodes = n_nodes;
  g_nr_semi.n_size = n_size;
  g_nr_semi.n_diodes = n_diodes;
  g_nr_semi.n_bjts = n_bjts;
  g_nr_semi.n_mos = n_mos;
  g_nr_semi.d_has_any_cap = d_has_any_cap;
  g_nr_semi.b_has_any_cap = b_has_any_cap;
  g_nr_semi.m_has_any_cap = m_has_any_cap;
  g_nr_semi.has_any_cap = d_has_any_cap || b_has_any_cap || m_has_any_cap;
  g_nr_semi.m_has_any_gamma = m_has_any_gamma;

  g_nr_semi.d_a = std::move(d_a); g_nr_semi.d_c = std::move(d_c); g_nr_semi.d_ax_slots = std::move(d_ax_slots);
  g_nr_semi.d_isat = std::move(d_isat); g_nr_semi.d_nvt = std::move(d_nvt); g_nr_semi.d_vcrit = std::move(d_vcrit);
  g_nr_semi.d_bv = std::move(d_bv); g_nr_semi.d_ibv = std::move(d_ibv); g_nr_semi.d_vcrit_bv = std::move(d_vcrit_bv);
  g_nr_semi.d_has_cap = std::move(d_has_cap);
  g_nr_semi.d_cjo = std::move(d_cjo); g_nr_semi.d_vj = std::move(d_vj); g_nr_semi.d_mj = std::move(d_mj);
  g_nr_semi.d_fc = std::move(d_fc); g_nr_semi.d_tt = std::move(d_tt);
  g_nr_semi.d_fcpb = std::move(d_fcpb); g_nr_semi.d_f1 = std::move(d_f1); g_nr_semi.d_qfcpb = std::move(d_qfcpb);
  g_nr_semi.d_f2 = std::move(d_f2); g_nr_semi.d_f3 = std::move(d_f3);

  g_nr_semi.b_c = std::move(b_c); g_nr_semi.b_b = std::move(b_b); g_nr_semi.b_e = std::move(b_e);
  g_nr_semi.b_ax_slots = std::move(b_ax_slots);
  g_nr_semi.b_pol = std::move(b_pol); g_nr_semi.b_isat = std::move(b_isat); g_nr_semi.b_bf = std::move(b_bf);
  g_nr_semi.b_br = std::move(b_br); g_nr_semi.b_vtf = std::move(b_vtf); g_nr_semi.b_vtr = std::move(b_vtr);
  g_nr_semi.b_vcrit = std::move(b_vcrit); g_nr_semi.b_vaf = std::move(b_vaf); g_nr_semi.b_var_early = std::move(b_var_early);
  g_nr_semi.b_ikf = std::move(b_ikf); g_nr_semi.b_ikr = std::move(b_ikr); g_nr_semi.b_ise = std::move(b_ise);
  g_nr_semi.b_vte = std::move(b_vte); g_nr_semi.b_isc = std::move(b_isc); g_nr_semi.b_vtc = std::move(b_vtc);
  g_nr_semi.b_has_cap = std::move(b_has_cap);
  g_nr_semi.b_cje = std::move(b_cje); g_nr_semi.b_vje = std::move(b_vje); g_nr_semi.b_mje = std::move(b_mje);
  g_nr_semi.b_cjc = std::move(b_cjc); g_nr_semi.b_vjc = std::move(b_vjc); g_nr_semi.b_mjc = std::move(b_mjc);
  g_nr_semi.b_fc = std::move(b_fc); g_nr_semi.b_tf = std::move(b_tf); g_nr_semi.b_tr = std::move(b_tr);
  g_nr_semi.b_itf = std::move(b_itf); g_nr_semi.b_vtf_cap = std::move(b_vtf_cap); g_nr_semi.b_xtf = std::move(b_xtf);
  g_nr_semi.b_be_fcpb = std::move(b_be_fcpb); g_nr_semi.b_be_f1 = std::move(b_be_f1); g_nr_semi.b_be_qfcpb = std::move(b_be_qfcpb);
  g_nr_semi.b_be_f2 = std::move(b_be_f2); g_nr_semi.b_be_f3 = std::move(b_be_f3);
  g_nr_semi.b_bc_fcpb = std::move(b_bc_fcpb); g_nr_semi.b_bc_f1 = std::move(b_bc_f1); g_nr_semi.b_bc_qfcpb = std::move(b_bc_qfcpb);
  g_nr_semi.b_bc_f2 = std::move(b_bc_f2); g_nr_semi.b_bc_f3 = std::move(b_bc_f3);

  g_nr_semi.m_d = std::move(m_d); g_nr_semi.m_g = std::move(m_g); g_nr_semi.m_s = std::move(m_s); g_nr_semi.m_b = std::move(m_b);
  g_nr_semi.m_ax_slots = std::move(m_ax_slots);
  g_nr_semi.m_pol = std::move(m_pol); g_nr_semi.m_vto0 = std::move(m_vto0); g_nr_semi.m_beta = std::move(m_beta);
  g_nr_semi.m_lam = std::move(m_lam); g_nr_semi.m_gamma = std::move(m_gamma); g_nr_semi.m_phi = std::move(m_phi);
  g_nr_semi.m_sqrt_phi = std::move(m_sqrt_phi); g_nr_semi.m_isat = std::move(m_isat); g_nr_semi.m_vt = std::move(m_vt);
  g_nr_semi.m_vcrit = std::move(m_vcrit); g_nr_semi.m_has_bd = std::move(m_has_bd); g_nr_semi.m_has_bs = std::move(m_has_bs);
  g_nr_semi.m_has_cap = std::move(m_has_cap);
  g_nr_semi.m_oxide_cap = std::move(m_oxide_cap); g_nr_semi.m_cgs_ovl = std::move(m_cgs_ovl);
  g_nr_semi.m_cgd_ovl = std::move(m_cgd_ovl); g_nr_semi.m_cgb_ovl = std::move(m_cgb_ovl);
  g_nr_semi.m_czbd = std::move(m_czbd); g_nr_semi.m_czbs = std::move(m_czbs);
  g_nr_semi.m_pb = std::move(m_pb); g_nr_semi.m_mj = std::move(m_mj); g_nr_semi.m_fc = std::move(m_fc);
  g_nr_semi.m_fcpb = std::move(m_fcpb); g_nr_semi.m_f1 = std::move(m_f1);
  g_nr_semi.m_f2 = std::move(m_f2); g_nr_semi.m_f3 = std::move(m_f3);
  g_nr_semi.diag_ax_slots = std::move(diag_ax_slots);

  g_nr_semi.step_ax.resize(g_kr.Ax.size());
  g_nr_semi.work_z.resize(static_cast<size_t>(n_size));
  g_nr_semi.prev_x.resize(static_cast<size_t>(n_size));
  g_nr_semi.step_ax_loaded = false;
  g_nr_semi.has_state = false;
  g_nr_semi.has_trial = false;

  g_nr_semi.state_vd.assign(nd, 0.0); g_nr_semi.trial_vd.assign(nd, 0.0); g_nr_semi.nxt_vd.assign(nd, 0.0);
  g_nr_semi.state_vb.assign(nb * 2, 0.0); g_nr_semi.trial_vb.assign(nb * 2, 0.0); g_nr_semi.nxt_vb.assign(nb * 2, 0.0);
  g_nr_semi.state_vm.assign(nm * 5, 0.0); g_nr_semi.trial_vm.assign(nm * 5, 0.0); g_nr_semi.nxt_vm.assign(nm * 5, 0.0);

  g_nr_semi.d_q_prev.assign(nd, 0.0); g_nr_semi.d_q_prev2.assign(nd, 0.0); g_nr_semi.d_i_prev.assign(nd, 0.0);
  g_nr_semi.b_qbe_prev.assign(nb, 0.0); g_nr_semi.b_qbe_prev2.assign(nb, 0.0); g_nr_semi.b_ibe_prev.assign(nb, 0.0);
  g_nr_semi.b_qbc_prev.assign(nb, 0.0); g_nr_semi.b_qbc_prev2.assign(nb, 0.0); g_nr_semi.b_ibc_prev.assign(nb, 0.0);
  g_nr_semi.m_qbd_prev.assign(nm, 0.0); g_nr_semi.m_qbd_prev2.assign(nm, 0.0); g_nr_semi.m_ibd_prev.assign(nm, 0.0);
  g_nr_semi.m_qbs_prev.assign(nm, 0.0); g_nr_semi.m_qbs_prev2.assign(nm, 0.0); g_nr_semi.m_ibs_prev.assign(nm, 0.0);
  g_nr_semi.m_cgs_prev.assign(nm, 0.0); g_nr_semi.m_cgd_prev.assign(nm, 0.0); g_nr_semi.m_cgb_prev.assign(nm, 0.0);
  g_nr_semi.m_igs_prev.assign(nm, 0.0); g_nr_semi.m_igd_prev.assign(nm, 0.0); g_nr_semi.m_igb_prev.assign(nm, 0.0);
  g_nr_semi.m_vgs_prev.assign(nm, 0.0); g_nr_semi.m_vgd_prev.assign(nm, 0.0); g_nr_semi.m_vgb_prev.assign(nm, 0.0);
  g_nr_semi.m_dqgs_prev.assign(nm, 0.0); g_nr_semi.m_dqgd_prev.assign(nm, 0.0); g_nr_semi.m_dqgb_prev.assign(nm, 0.0);
  g_nr_semi.tmp_d_q.assign(nd, 0.0); g_nr_semi.tmp_d_i.assign(nd, 0.0);
  g_nr_semi.tmp_b_qbe.assign(nb, 0.0); g_nr_semi.tmp_b_qbc.assign(nb, 0.0);
  g_nr_semi.tmp_b_ibe.assign(nb, 0.0); g_nr_semi.tmp_b_ibc.assign(nb, 0.0);
  g_nr_semi.tmp_m_qbd.assign(nm, 0.0); g_nr_semi.tmp_m_ibd.assign(nm, 0.0);
  g_nr_semi.tmp_m_qbs.assign(nm, 0.0); g_nr_semi.tmp_m_ibs.assign(nm, 0.0);
  g_nr_semi.tmp_m_cgs.assign(nm, 0.0); g_nr_semi.tmp_m_cgd.assign(nm, 0.0); g_nr_semi.tmp_m_cgb.assign(nm, 0.0);
  g_nr_semi.tmp_m_igs.assign(nm, 0.0); g_nr_semi.tmp_m_igd.assign(nm, 0.0); g_nr_semi.tmp_m_igb.assign(nm, 0.0);
  g_nr_semi.tmp_m_vgs.assign(nm, 0.0); g_nr_semi.tmp_m_vgd.assign(nm, 0.0); g_nr_semi.tmp_m_vgb.assign(nm, 0.0);
  g_nr_semi.tmp_m_dqgs.assign(nm, 0.0); g_nr_semi.tmp_m_dqgd.assign(nm, 0.0); g_nr_semi.tmp_m_dqgb.assign(nm, 0.0);

  g_nr_semi.d_cache_valid.assign(nd, 0);
  g_nr_semi.d_cache_v.assign(nd, 0.0);
  g_nr_semi.d_cache_stamp.assign(nd * 2, 0.0);

  g_nr_semi.b_cache_valid.assign(nb, 0);
  g_nr_semi.b_cache_v.assign(nb * 2, 0.0);
  g_nr_semi.b_cache_stamp.assign(nb * 8, 0.0);

  g_nr_semi.m_cache_valid.assign(nm, 0);
  g_nr_semi.m_cache_v.assign(nm * 5, 0.0);
  g_nr_semi.m_cache_stamp.assign(nm * 14, 0.0);
  g_nr_semi.m_cache_vov.assign(nm, 0.0);
  g_nr_semi.m_cache_idd.assign(nm, 0.0);

  g_nr_semi.cap_epoch = 1;
  g_nr_semi.last_cap_epoch = 0;
  g_nr_semi.last_alpha = -1.0;
  g_nr_semi.pattern_epoch = g_pattern_epoch;
  g_nr_semi.ready = true;
  return 0;
}

int slu_nr_semi_set_state(
    const double* vd_in, const double* vb_in, const double* vm_in,
    const double* d_cap_in, const double* b_cap_in, const double* m_cap_in) {
  if (!g_nr_semi.ready || g_nr_semi.pattern_epoch != g_pattern_epoch) return -1;
  if (g_nr_semi.n_diodes > 0 && !vd_in) return -1;
  if (g_nr_semi.n_bjts > 0 && !vb_in) return -1;
  if (g_nr_semi.n_mos > 0 && !vm_in) return -1;
  if (g_nr_semi.d_has_any_cap && !d_cap_in) return -1;
  if (g_nr_semi.b_has_any_cap && !b_cap_in) return -1;
  if (g_nr_semi.m_has_any_cap && !m_cap_in) return -1;

  for (int d = 0; d < g_nr_semi.n_diodes; ++d) {
    if (!std::isfinite(vd_in[d])) return -1;
  }
  for (int i = 0; i < g_nr_semi.n_bjts * 2; ++i) {
    if (!std::isfinite(vb_in[i])) return -1;
  }
  for (int i = 0; i < g_nr_semi.n_mos * 5; ++i) {
    if (!std::isfinite(vm_in[i])) return -1;
  }
  if (g_nr_semi.d_has_any_cap) {
    for (int i = 0; i < g_nr_semi.n_diodes * 3; ++i) {
      if (!std::isfinite(d_cap_in[i])) return -1;
    }
  }
  if (g_nr_semi.b_has_any_cap) {
    for (int i = 0; i < g_nr_semi.n_bjts * 6; ++i) {
      if (!std::isfinite(b_cap_in[i])) return -1;
    }
  }
  if (g_nr_semi.m_has_any_cap) {
    for (int i = 0; i < g_nr_semi.n_mos * 18; ++i) {
      if (!std::isfinite(m_cap_in[i])) return -1;
    }
  }

  g_nr_semi.has_trial = false;
  nr_mos_clear_trial();
  if (g_nr_semi.n_diodes > 0) {
    std::memcpy(g_nr_semi.state_vd.data(), vd_in, static_cast<size_t>(g_nr_semi.n_diodes) * sizeof(double));
  }
  if (g_nr_semi.n_bjts > 0) {
    std::memcpy(g_nr_semi.state_vb.data(), vb_in, static_cast<size_t>(g_nr_semi.n_bjts) * 2 * sizeof(double));
  }
  if (g_nr_semi.n_mos > 0) {
    std::memcpy(g_nr_semi.state_vm.data(), vm_in, static_cast<size_t>(g_nr_semi.n_mos) * 5 * sizeof(double));
  }
  if (g_nr_semi.d_has_any_cap) {
    for (int d = 0; d < g_nr_semi.n_diodes; ++d) {
      g_nr_semi.d_q_prev[d] = d_cap_in[3 * d];
      g_nr_semi.d_q_prev2[d] = d_cap_in[3 * d + 1];
      g_nr_semi.d_i_prev[d] = d_cap_in[3 * d + 2];
    }
  }
  if (g_nr_semi.b_has_any_cap) {
    for (int q = 0; q < g_nr_semi.n_bjts; ++q) {
      g_nr_semi.b_qbe_prev[q] = b_cap_in[6 * q];
      g_nr_semi.b_qbe_prev2[q] = b_cap_in[6 * q + 1];
      g_nr_semi.b_ibe_prev[q] = b_cap_in[6 * q + 2];
      g_nr_semi.b_qbc_prev[q] = b_cap_in[6 * q + 3];
      g_nr_semi.b_qbc_prev2[q] = b_cap_in[6 * q + 4];
      g_nr_semi.b_ibc_prev[q] = b_cap_in[6 * q + 5];
    }
  }
  if (g_nr_semi.m_has_any_cap) {
    for (int m = 0; m < g_nr_semi.n_mos; ++m) {
      const double* mc = m_cap_in + 18 * m;
      g_nr_semi.m_qbd_prev[m] = mc[0]; g_nr_semi.m_qbd_prev2[m] = mc[1]; g_nr_semi.m_ibd_prev[m] = mc[2];
      g_nr_semi.m_qbs_prev[m] = mc[3]; g_nr_semi.m_qbs_prev2[m] = mc[4]; g_nr_semi.m_ibs_prev[m] = mc[5];
      g_nr_semi.m_cgs_prev[m] = mc[6]; g_nr_semi.m_cgd_prev[m] = mc[7]; g_nr_semi.m_cgb_prev[m] = mc[8];
      g_nr_semi.m_igs_prev[m] = mc[9]; g_nr_semi.m_igd_prev[m] = mc[10]; g_nr_semi.m_igb_prev[m] = mc[11];
      g_nr_semi.m_vgs_prev[m] = mc[12]; g_nr_semi.m_vgd_prev[m] = mc[13]; g_nr_semi.m_vgb_prev[m] = mc[14];
      g_nr_semi.m_dqgs_prev[m] = mc[15]; g_nr_semi.m_dqgd_prev[m] = mc[16]; g_nr_semi.m_dqgb_prev[m] = mc[17];
    }
  }
  g_nr_semi.cap_epoch++;
  g_nr_semi.has_state = true;
  return 0;
}

int slu_nr_semi_get_cap_state(double* out_d_cap, double* out_b_cap, double* out_m_cap) {
  if (!g_nr_semi.ready || !g_nr_semi.has_state) return -1;
  if (g_nr_semi.d_has_any_cap && out_d_cap) {
    for (int d = 0; d < g_nr_semi.n_diodes; ++d) {
      out_d_cap[3 * d] = g_nr_semi.d_q_prev[d];
      out_d_cap[3 * d + 1] = g_nr_semi.d_q_prev2[d];
      out_d_cap[3 * d + 2] = g_nr_semi.d_i_prev[d];
    }
  }
  if (g_nr_semi.b_has_any_cap && out_b_cap) {
    for (int q = 0; q < g_nr_semi.n_bjts; ++q) {
      out_b_cap[6 * q] = g_nr_semi.b_qbe_prev[q];
      out_b_cap[6 * q + 1] = g_nr_semi.b_qbe_prev2[q];
      out_b_cap[6 * q + 2] = g_nr_semi.b_ibe_prev[q];
      out_b_cap[6 * q + 3] = g_nr_semi.b_qbc_prev[q];
      out_b_cap[6 * q + 4] = g_nr_semi.b_qbc_prev2[q];
      out_b_cap[6 * q + 5] = g_nr_semi.b_ibc_prev[q];
    }
  }
  if (g_nr_semi.m_has_any_cap && out_m_cap) {
    for (int m = 0; m < g_nr_semi.n_mos; ++m) {
      double* mc = out_m_cap + 18 * m;
      mc[0] = g_nr_semi.m_qbd_prev[m]; mc[1] = g_nr_semi.m_qbd_prev2[m]; mc[2] = g_nr_semi.m_ibd_prev[m];
      mc[3] = g_nr_semi.m_qbs_prev[m]; mc[4] = g_nr_semi.m_qbs_prev2[m]; mc[5] = g_nr_semi.m_ibs_prev[m];
      mc[6] = g_nr_semi.m_cgs_prev[m]; mc[7] = g_nr_semi.m_cgd_prev[m]; mc[8] = g_nr_semi.m_cgb_prev[m];
      mc[9] = g_nr_semi.m_igs_prev[m]; mc[10] = g_nr_semi.m_igd_prev[m]; mc[11] = g_nr_semi.m_igb_prev[m];
      mc[12] = g_nr_semi.m_vgs_prev[m]; mc[13] = g_nr_semi.m_vgd_prev[m]; mc[14] = g_nr_semi.m_vgb_prev[m];
      mc[15] = g_nr_semi.m_dqgs_prev[m]; mc[16] = g_nr_semi.m_dqgd_prev[m]; mc[17] = g_nr_semi.m_dqgb_prev[m];
    }
  }
  return 0;
}

int slu_nr_semi_commit_state(
    double a0, double a1, double a2, double b1,
    double* out_di, double* out_bibe, double* out_bibc, double* out_m_caps_i) {
  if (!g_nr_semi.ready || g_nr_semi.pattern_epoch != g_pattern_epoch || !g_nr_semi.has_trial) return -1;
  if (!std::isfinite(a0) || !std::isfinite(a1) || !std::isfinite(a2) || !std::isfinite(b1)) return -1;
  if (g_nr_semi.has_any_cap) {
    if (a0 != g_nr_semi.trial_alpha || a1 != g_nr_semi.trial_a1 ||
        a2 != g_nr_semi.trial_a2 || b1 != g_nr_semi.trial_b1) return -1;
  }

  const int nd = g_nr_semi.n_diodes;
  const int nb = g_nr_semi.n_bjts;
  const int nm = g_nr_semi.n_mos;
  const double EXP_P80 = std::exp(80.0);
  const double EXP_M80 = std::exp(-80.0);
  const double BJT_E_MAX = std::exp(50.0);
  const double BJT_E_MIN = std::exp(-50.0);
  if (g_nr_semi.d_has_any_cap) {
    for (int d = 0; d < nd; ++d) {
      if (g_nr_semi.d_has_cap[d] == 0) {
        g_nr_semi.tmp_d_q[d] = 0.0;
        g_nr_semi.tmp_d_i[d] = 0.0;
        continue;
      }
      const double vdi = g_nr_semi.trial_vd[d];
      const double idFwd = g_nr_semi.d_isat[d] * (nr_exp_lin(vdi / g_nr_semi.d_nvt[d], 80.0, EXP_P80, EXP_M80) - 1.0);
      double depQ = 0.0, depC = 0.0;
      nr_eval_depl(
        vdi, g_nr_semi.d_cjo[d], g_nr_semi.d_vj[d], g_nr_semi.d_mj[d],
        g_nr_semi.d_fcpb[d], g_nr_semi.d_f1[d], g_nr_semi.d_qfcpb[d],
        g_nr_semi.d_f2[d], g_nr_semi.d_f3[d], depQ, depC);
      const double qNow = g_nr_semi.d_tt[d] * idFwd + depQ;
      const double iNow = a0 * qNow - (a1 * g_nr_semi.d_q_prev[d] - a2 * g_nr_semi.d_q_prev2[d] + b1 * g_nr_semi.d_i_prev[d]);
      if (!std::isfinite(qNow) || !std::isfinite(iNow)) return -1;
      g_nr_semi.tmp_d_q[d] = qNow;
      g_nr_semi.tmp_d_i[d] = iNow;
    }
  }
  if (g_nr_semi.b_has_any_cap) {
    for (int q = 0; q < nb; ++q) {
      if (g_nr_semi.b_has_cap[q] == 0) {
        g_nr_semi.tmp_b_qbe[q] = 0.0;
        g_nr_semi.tmp_b_qbc[q] = 0.0;
        g_nr_semi.tmp_b_ibe[q] = 0.0;
        g_nr_semi.tmp_b_ibc[q] = 0.0;
        continue;
      }
      const double vbe = g_nr_semi.trial_vb[2 * q];
      const double vbc = g_nr_semi.trial_vb[2 * q + 1];
      const double ifwd = g_nr_semi.b_isat[q] * (nr_exp_lin(vbe / g_nr_semi.b_vtf[q], 50.0, BJT_E_MAX, BJT_E_MIN) - 1.0);
      const double irev = g_nr_semi.b_isat[q] * (nr_exp_lin(vbc / g_nr_semi.b_vtr[q], 50.0, BJT_E_MAX, BJT_E_MIN) - 1.0);
      double qbeNow, cbeDummy, cbeBcDummy, qbcNow, cbcDummy;
      nr_eval_bjt_cap(q, vbe, vbc, ifwd, irev, 0.0, 0.0, qbeNow, cbeDummy, cbeBcDummy, qbcNow, cbcDummy);
      const double ibeNow = a0 * qbeNow - (a1 * g_nr_semi.b_qbe_prev[q] - a2 * g_nr_semi.b_qbe_prev2[q] + b1 * g_nr_semi.b_ibe_prev[q]);
      const double ibcNow = a0 * qbcNow - (a1 * g_nr_semi.b_qbc_prev[q] - a2 * g_nr_semi.b_qbc_prev2[q] + b1 * g_nr_semi.b_ibc_prev[q]);
      if (!std::isfinite(qbeNow) || !std::isfinite(qbcNow) || !std::isfinite(ibeNow) || !std::isfinite(ibcNow)) return -1;
      g_nr_semi.tmp_b_qbe[q] = qbeNow;
      g_nr_semi.tmp_b_qbc[q] = qbcNow;
      g_nr_semi.tmp_b_ibe[q] = ibeNow;
      g_nr_semi.tmp_b_ibc[q] = ibcNow;
    }
  }
  if (g_nr_semi.m_has_any_cap) {
    for (int m = 0, b = 0; m < nm; ++m, b += 5) {
      if (g_nr_semi.m_has_cap[m] == 0) {
        g_nr_semi.tmp_m_cgs[m] = 0.0; g_nr_semi.tmp_m_cgd[m] = 0.0; g_nr_semi.tmp_m_cgb[m] = 0.0;
        g_nr_semi.tmp_m_igs[m] = 0.0; g_nr_semi.tmp_m_igd[m] = 0.0; g_nr_semi.tmp_m_igb[m] = 0.0;
        g_nr_semi.tmp_m_vgs[m] = 0.0; g_nr_semi.tmp_m_vgd[m] = 0.0; g_nr_semi.tmp_m_vgb[m] = 0.0;
        g_nr_semi.tmp_m_dqgs[m] = 0.0; g_nr_semi.tmp_m_dqgd[m] = 0.0; g_nr_semi.tmp_m_dqgb[m] = 0.0;
        g_nr_semi.tmp_m_qbd[m] = 0.0; g_nr_semi.tmp_m_ibd[m] = 0.0;
        g_nr_semi.tmp_m_qbs[m] = 0.0; g_nr_semi.tmp_m_ibs[m] = 0.0;
        continue;
      }
      const double vgs = g_nr_semi.trial_vm[b];
      const double vds = g_nr_semi.trial_vm[b + 1];
      const double vsb = g_nr_semi.trial_vm[b + 2];
      const double vbd = g_nr_semi.trial_vm[b + 3];
      const double vbs = g_nr_semi.trial_vm[b + 4];
      const double pol = g_nr_semi.m_pol[m];
      const MosCapEval c = nr_eval_mos_caps(m, vgs, vds, vsb, vbd, vbs);
      const double vgsExt = pol * vgs;
      const double vgdExt = pol * (vgs - vds);
      const double vgbExt = pol * (vgs - vbs);
      const double cgsEff = 0.5 * (c.cgs + g_nr_semi.m_cgs_prev[m]);
      const double cgdEff = 0.5 * (c.cgd + g_nr_semi.m_cgd_prev[m]);
      const double cgbEff = 0.5 * (c.cgb + g_nr_semi.m_cgb_prev[m]);
      const double dqGs = cgsEff * (vgsExt - g_nr_semi.m_vgs_prev[m]);
      const double dqGd = cgdEff * (vgdExt - g_nr_semi.m_vgd_prev[m]);
      const double dqGb = cgbEff * (vgbExt - g_nr_semi.m_vgb_prev[m]);
      const double igsNow = a0 * dqGs - a2 * g_nr_semi.m_dqgs_prev[m] - b1 * g_nr_semi.m_igs_prev[m];
      const double igdNow = a0 * dqGd - a2 * g_nr_semi.m_dqgd_prev[m] - b1 * g_nr_semi.m_igd_prev[m];
      const double igbNow = a0 * dqGb - a2 * g_nr_semi.m_dqgb_prev[m] - b1 * g_nr_semi.m_igb_prev[m];
      const double ibdNow = a0 * c.qbd - (a1 * g_nr_semi.m_qbd_prev[m] - a2 * g_nr_semi.m_qbd_prev2[m] + b1 * g_nr_semi.m_ibd_prev[m]);
      const double ibsNow = a0 * c.qbs - (a1 * g_nr_semi.m_qbs_prev[m] - a2 * g_nr_semi.m_qbs_prev2[m] + b1 * g_nr_semi.m_ibs_prev[m]);
      if (!std::isfinite(igsNow) || !std::isfinite(igdNow) || !std::isfinite(igbNow) ||
          !std::isfinite(ibdNow) || !std::isfinite(ibsNow) || !std::isfinite(c.qbd) || !std::isfinite(c.qbs)) return -1;
      g_nr_semi.tmp_m_cgs[m] = c.cgs; g_nr_semi.tmp_m_cgd[m] = c.cgd; g_nr_semi.tmp_m_cgb[m] = c.cgb;
      g_nr_semi.tmp_m_igs[m] = igsNow; g_nr_semi.tmp_m_igd[m] = igdNow; g_nr_semi.tmp_m_igb[m] = igbNow;
      g_nr_semi.tmp_m_vgs[m] = vgsExt; g_nr_semi.tmp_m_vgd[m] = vgdExt; g_nr_semi.tmp_m_vgb[m] = vgbExt;
      g_nr_semi.tmp_m_dqgs[m] = dqGs; g_nr_semi.tmp_m_dqgd[m] = dqGd; g_nr_semi.tmp_m_dqgb[m] = dqGb;
      g_nr_semi.tmp_m_qbd[m] = c.qbd; g_nr_semi.tmp_m_ibd[m] = ibdNow;
      g_nr_semi.tmp_m_qbs[m] = c.qbs; g_nr_semi.tmp_m_ibs[m] = ibsNow;
    }
  }

  std::swap(g_nr_semi.state_vd, g_nr_semi.trial_vd);
  std::swap(g_nr_semi.state_vb, g_nr_semi.trial_vb);
  std::swap(g_nr_semi.state_vm, g_nr_semi.trial_vm);
  g_nr_semi.has_state = true;
  g_nr_semi.has_trial = false;
  g_nr_semi.cap_epoch++;

  if (g_nr_semi.d_has_any_cap) {
    for (int d = 0; d < nd; ++d) {
      if (g_nr_semi.d_has_cap[d] == 0) {
        if (out_di) out_di[d] = 0.0;
        continue;
      }
      g_nr_semi.d_i_prev[d] = g_nr_semi.tmp_d_i[d];
      g_nr_semi.d_q_prev2[d] = g_nr_semi.d_q_prev[d];
      g_nr_semi.d_q_prev[d] = g_nr_semi.tmp_d_q[d];
      if (out_di) out_di[d] = g_nr_semi.tmp_d_i[d];
    }
  }
  if (g_nr_semi.b_has_any_cap) {
    for (int q = 0; q < nb; ++q) {
      if (g_nr_semi.b_has_cap[q] == 0) {
        if (out_bibe) out_bibe[q] = 0.0;
        if (out_bibc) out_bibc[q] = 0.0;
        continue;
      }
      g_nr_semi.b_ibe_prev[q] = g_nr_semi.tmp_b_ibe[q];
      g_nr_semi.b_ibc_prev[q] = g_nr_semi.tmp_b_ibc[q];
      g_nr_semi.b_qbe_prev2[q] = g_nr_semi.b_qbe_prev[q];
      g_nr_semi.b_qbc_prev2[q] = g_nr_semi.b_qbc_prev[q];
      g_nr_semi.b_qbe_prev[q] = g_nr_semi.tmp_b_qbe[q];
      g_nr_semi.b_qbc_prev[q] = g_nr_semi.tmp_b_qbc[q];
      if (out_bibe) out_bibe[q] = g_nr_semi.tmp_b_ibe[q];
      if (out_bibc) out_bibc[q] = g_nr_semi.tmp_b_ibc[q];
    }
  }
  if (g_nr_semi.m_has_any_cap) {
    for (int m = 0; m < nm; ++m) {
      if (g_nr_semi.m_has_cap[m] == 0) {
        if (out_m_caps_i) {
          out_m_caps_i[5 * m] = 0.0; out_m_caps_i[5 * m + 1] = 0.0; out_m_caps_i[5 * m + 2] = 0.0;
          out_m_caps_i[5 * m + 3] = 0.0; out_m_caps_i[5 * m + 4] = 0.0;
        }
        continue;
      }
      g_nr_semi.m_cgs_prev[m] = g_nr_semi.tmp_m_cgs[m];
      g_nr_semi.m_cgd_prev[m] = g_nr_semi.tmp_m_cgd[m];
      g_nr_semi.m_cgb_prev[m] = g_nr_semi.tmp_m_cgb[m];
      g_nr_semi.m_igs_prev[m] = g_nr_semi.tmp_m_igs[m];
      g_nr_semi.m_igd_prev[m] = g_nr_semi.tmp_m_igd[m];
      g_nr_semi.m_igb_prev[m] = g_nr_semi.tmp_m_igb[m];
      g_nr_semi.m_vgs_prev[m] = g_nr_semi.tmp_m_vgs[m];
      g_nr_semi.m_vgd_prev[m] = g_nr_semi.tmp_m_vgd[m];
      g_nr_semi.m_vgb_prev[m] = g_nr_semi.tmp_m_vgb[m];
      g_nr_semi.m_dqgs_prev[m] = g_nr_semi.tmp_m_dqgs[m];
      g_nr_semi.m_dqgd_prev[m] = g_nr_semi.tmp_m_dqgd[m];
      g_nr_semi.m_dqgb_prev[m] = g_nr_semi.tmp_m_dqgb[m];
      g_nr_semi.m_ibd_prev[m] = g_nr_semi.tmp_m_ibd[m];
      g_nr_semi.m_ibs_prev[m] = g_nr_semi.tmp_m_ibs[m];
      g_nr_semi.m_qbd_prev2[m] = g_nr_semi.m_qbd_prev[m];
      g_nr_semi.m_qbs_prev2[m] = g_nr_semi.m_qbs_prev[m];
      g_nr_semi.m_qbd_prev[m] = g_nr_semi.tmp_m_qbd[m];
      g_nr_semi.m_qbs_prev[m] = g_nr_semi.tmp_m_qbs[m];
      if (out_m_caps_i) {
        out_m_caps_i[5 * m] = g_nr_semi.tmp_m_igs[m];
        out_m_caps_i[5 * m + 1] = g_nr_semi.tmp_m_igd[m];
        out_m_caps_i[5 * m + 2] = g_nr_semi.tmp_m_igb[m];
        out_m_caps_i[5 * m + 3] = g_nr_semi.tmp_m_ibd[m];
        out_m_caps_i[5 * m + 4] = g_nr_semi.tmp_m_ibs[m];
      }
    }
  }
  return 0;
}

static int nr_semi_solve_core(
    const double* step_z, const double* init_prev_x,
    double gmin, int max_iters, int conservative, double tol_ratio,
    double alpha, double a1, double a2, double b1,
    double* out_x, int* out_iters) {
  const size_t ax_len = g_kr.Ax.size();
  const double* step_ax = g_nr_semi.step_ax.data();
  const int n_nodes = g_nr_semi.n_nodes;
  const int n_size = g_nr_semi.n_size;
  const int nd = g_nr_semi.n_diodes;
  const int nb = g_nr_semi.n_bjts;
  const int nm = g_nr_semi.n_mos;
  const bool d_has_any_cap = g_nr_semi.d_has_any_cap;
  const bool b_has_any_cap = g_nr_semi.b_has_any_cap;
  const bool m_has_any_cap = g_nr_semi.m_has_any_cap;
  const bool has_gamma = g_nr_semi.m_has_any_gamma;
  const bool need_sb = has_gamma || m_has_any_cap;
  const int* diagSlots = g_nr_semi.diag_ax_slots.data();

  double* cur_vd = g_nr_semi.trial_vd.data();
  double* nxt_vd = g_nr_semi.nxt_vd.data();
  double* cur_vb = g_nr_semi.trial_vb.data();
  double* nxt_vb = g_nr_semi.nxt_vb.data();
  double* cur_vm = g_nr_semi.trial_vm.data();
  double* nxt_vm = g_nr_semi.nxt_vm.data();

  double* work_z = g_nr_semi.work_z.data();
  double* prev_x = g_nr_semi.prev_x.data();
  std::memcpy(prev_x, init_prev_x, static_cast<size_t>(n_size) * sizeof(double));

  uint8_t* dValid = g_nr_semi.d_cache_valid.data();
  double* dCV = g_nr_semi.d_cache_v.data();
  double* dCStamp = g_nr_semi.d_cache_stamp.data();
  uint8_t* bValid = g_nr_semi.b_cache_valid.data();
  double* bCV = g_nr_semi.b_cache_v.data();
  double* bCStamp = g_nr_semi.b_cache_stamp.data();
  uint8_t* mValid = g_nr_semi.m_cache_valid.data();
  double* mCV = g_nr_semi.m_cache_v.data();
  double* mCStamp = g_nr_semi.m_cache_stamp.data();
  double* mCVov = g_nr_semi.m_cache_vov.data();
  double* mCIdd = g_nr_semi.m_cache_idd.data();

  if (g_nr_semi.has_any_cap &&
      (g_nr_semi.cap_epoch != g_nr_semi.last_cap_epoch ||
       alpha != g_nr_semi.last_alpha || a1 != g_nr_semi.last_a1 ||
       a2 != g_nr_semi.last_a2 || b1 != g_nr_semi.last_b1)) {
    if (d_has_any_cap) {
      for (int d = 0; d < nd; ++d) {
        if (g_nr_semi.d_has_cap[d]) dValid[d] = 0;
      }
    }
    if (b_has_any_cap) {
      for (int q = 0; q < nb; ++q) {
        if (g_nr_semi.b_has_cap[q]) bValid[q] = 0;
      }
    }
    if (m_has_any_cap) {
      for (int m = 0; m < nm; ++m) {
        if (g_nr_semi.m_has_cap[m]) mValid[m] = 0;
      }
    }
    g_nr_semi.last_cap_epoch = g_nr_semi.cap_epoch;
    g_nr_semi.last_alpha = alpha;
    g_nr_semi.last_a1 = a1;
    g_nr_semi.last_a2 = a2;
    g_nr_semi.last_b1 = b1;
  }

  const double EXP_P80 = std::exp(80.0);
  const double EXP_M80 = std::exp(-80.0);
  const double EXP_P60 = std::exp(60.0);
  const double EXP_M60 = std::exp(-60.0);
  const double BJT_E_MAX = std::exp(50.0);
  const double BJT_E_MIN = std::exp(-50.0);

  auto clear_all_caches = [&]() {
    if (nd > 0) std::fill_n(dValid, nd, static_cast<uint8_t>(0));
    if (nb > 0) std::fill_n(bValid, nb, static_cast<uint8_t>(0));
    if (nm > 0) std::fill_n(mValid, nm, static_cast<uint8_t>(0));
  };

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

    // 1. Diodes
    for (int d = 0, o = 0; d < nd; ++d, o += 4) {
      const double vdi = cur_vd[d];
      const double nvt = g_nr_semi.d_nvt[d];
      double gd, ieq;
      bool canBypass = false;
      if (dValid[d] == 1) {
        const double dv = vdi - dCV[d];
        const double cGd = dCStamp[2 * d];
        const double cIeq = dCStamp[2 * d + 1];
        const double cIdd = cGd * dCV[d] + cIeq;
        if (std::fabs(dv) <= std::min(1e-5 * std::max(std::fabs(vdi), std::fabs(dCV[d])) + 1e-7, 1e-4 * nvt) &&
            std::fabs(cGd * dv) <= 1e-5 * std::fabs(cIdd) + 1e-12) {
          canBypass = true;
        }
      }
      if (canBypass) {
        if (!fullRestamp) continue;
        gd = dCStamp[2 * d];
        ieq = dCStamp[2 * d + 1];
      } else {
        if (!fullRestamp) axDirtyIncremental = true;
        const double oldGd = fullRestamp ? 0.0 : dCStamp[2 * d];
        const double oldIeq = fullRestamp ? 0.0 : dCStamp[2 * d + 1];

        const double arg = vdi / nvt;
        double ex, dex;
        if (arg > 80.0) { ex = EXP_P80 * (1.0 + arg - 80.0); dex = EXP_P80; }
        else if (arg < -80.0) { ex = EXP_M80; dex = ex; }
        else { ex = std::exp(arg); dex = ex; }
        const double isat = g_nr_semi.d_isat[d];
        const double idFwd = isat * (ex - 1.0);
        const double gdFwd = (isat / nvt) * dex;
        double idd = idFwd + 1e-12 * vdi;
        gd = gdFwd + 1e-12;

        const double bv = g_nr_semi.d_bv[d];
        if (bv > 0.0) {
          const double bvArg = -(vdi + bv) / nvt;
          double ebv, debv;
          if (bvArg > 60.0) { ebv = EXP_P60 * (1.0 + bvArg - 60.0); debv = EXP_P60; }
          else if (bvArg < -60.0) { ebv = EXP_M60; debv = 0.0; }
          else { ebv = std::exp(bvArg); debv = ebv; }
          const double ibv = g_nr_semi.d_ibv[d];
          idd -= ibv * ebv;
          gd += (ibv / nvt) * debv;
        }

        if (alpha > 0.0 && g_nr_semi.d_has_cap[d]) {
          double depQ = 0.0, depC = 0.0;
          nr_eval_depl(
            vdi, g_nr_semi.d_cjo[d], g_nr_semi.d_vj[d], g_nr_semi.d_mj[d],
            g_nr_semi.d_fcpb[d], g_nr_semi.d_f1[d], g_nr_semi.d_qfcpb[d],
            g_nr_semi.d_f2[d], g_nr_semi.d_f3[d], depQ, depC);
          const double qNow = g_nr_semi.d_tt[d] * idFwd + depQ;
          const double capNow = g_nr_semi.d_tt[d] * gdFwd + depC;
          idd += alpha * qNow - (a1 * g_nr_semi.d_q_prev[d] - a2 * g_nr_semi.d_q_prev2[d] + b1 * g_nr_semi.d_i_prev[d]);
          gd += alpha * capNow;
        }
        ieq = idd - gd * vdi;
        dValid[d] = 1;
        dCV[d] = vdi;
        dCStamp[2 * d] = gd;
        dCStamp[2 * d + 1] = ieq;
        if (!fullRestamp) {
          gd -= oldGd;
          ieq -= oldIeq;
        }
      }
      const int* ds = g_nr_semi.d_ax_slots.data() + o;
      if (ds[0] >= 0) Ax[ds[0]] += gd;
      if (ds[1] >= 0) Ax[ds[1]] += gd;
      if (ds[2] >= 0) Ax[ds[2]] -= gd;
      if (ds[3] >= 0) Ax[ds[3]] -= gd;
      const int aIdx = g_nr_semi.d_a[d];
      const int cIdx = g_nr_semi.d_c[d];
      if (aIdx >= 0) work_z[aIdx] -= ieq;
      if (cIdx >= 0) work_z[cIdx] += ieq;
    }

    // 2. BJTs (Gummel-Poon + dynamic caps)
    for (int q = 0, bo = 0, o = 0; q < nb; ++q, bo += 8, o += 9) {
      const double vbe = cur_vb[2 * q];
      const double vbc = cur_vb[2 * q + 1];
      const double pol = g_nr_semi.b_pol[q];
      double gbe, gbc, gm, gmr, ieqBe, ieqBc, ieqCe, gbeBc;
      bool canBypass = false;
      if (bValid[q] == 1) {
        const double dvbe = vbe - bCV[2 * q];
        const double dvbc = vbc - bCV[2 * q + 1];
        const double cGbe = bCStamp[bo];
        const double cGbc = bCStamp[bo + 1];
        const double cGm = bCStamp[bo + 2];
        const double cGmr = bCStamp[bo + 3];
        const double cGbeBc = bCStamp[bo + 7];
        const double cIbe = cGbe * bCV[2 * q] + cGbeBc * bCV[2 * q + 1] + pol * bCStamp[bo + 4];
        const double cIbc = cGbc * bCV[2 * q + 1] + pol * bCStamp[bo + 5];
        const double cIce = cGm * bCV[2 * q] - cGmr * bCV[2 * q + 1] + pol * bCStamp[bo + 6];
        if (std::fabs(dvbe) <= std::min(1e-5 * std::max(std::fabs(vbe), std::fabs(bCV[2 * q])) + 1e-7, 1e-4 * g_nr_semi.b_vtf[q]) &&
            std::fabs(dvbc) <= std::min(1e-5 * std::max(std::fabs(vbc), std::fabs(bCV[2 * q + 1])) + 1e-7, 1e-4 * g_nr_semi.b_vtr[q]) &&
            std::fabs(cGbe * dvbe + cGbeBc * dvbc) <= 1e-5 * std::fabs(cIbe) + 1e-12 &&
            std::fabs(cGbc * dvbc) <= 1e-5 * std::fabs(cIbc) + 1e-12 &&
            std::fabs(cGm * dvbe - cGmr * dvbc) <= 1e-5 * std::fabs(cIce) + 1e-12) {
          canBypass = true;
        }
      }
      if (canBypass) {
        if (!fullRestamp) continue;
        gbe = bCStamp[bo];
        gbc = bCStamp[bo + 1];
        gm = bCStamp[bo + 2];
        gmr = bCStamp[bo + 3];
        ieqBe = bCStamp[bo + 4];
        ieqBc = bCStamp[bo + 5];
        ieqCe = bCStamp[bo + 6];
        gbeBc = bCStamp[bo + 7];
      } else {
        if (!fullRestamp) axDirtyIncremental = true;
        const double oldGbe = fullRestamp ? 0.0 : bCStamp[bo];
        const double oldGbc = fullRestamp ? 0.0 : bCStamp[bo + 1];
        const double oldGm = fullRestamp ? 0.0 : bCStamp[bo + 2];
        const double oldGmr = fullRestamp ? 0.0 : bCStamp[bo + 3];
        const double oldIeqBe = fullRestamp ? 0.0 : bCStamp[bo + 4];
        const double oldIeqBc = fullRestamp ? 0.0 : bCStamp[bo + 5];
        const double oldIeqCe = fullRestamp ? 0.0 : bCStamp[bo + 6];
        const double oldGbeBc = fullRestamp ? 0.0 : bCStamp[bo + 7];

        const BjtGpEval gp = nr_eval_bjt_gp(q, vbe, vbc, BJT_E_MAX, BJT_E_MIN);
        gbe = gp.gbe;
        gbc = gp.gbc;
        gm = gp.gm;
        gmr = gp.gmr;
        gbeBc = 0.0;
        ieqBe = pol * (gp.ibe - gbe * vbe);
        ieqBc = pol * (gp.ibc - gbc * vbc);
        ieqCe = pol * (gp.iCe - gm * vbe + gmr * vbc);

        if (alpha > 0.0 && g_nr_semi.b_has_cap[q]) {
          double qbe, cbe, cbeBc, qbc, cbc;
          nr_eval_bjt_cap(q, vbe, vbc, gp.ifwd, gp.irev, gp.gmfRaw, gp.gmrRaw, qbe, cbe, cbeBc, qbc, cbc);
          const double gCapBe = alpha * cbe;
          gbeBc = alpha * cbeBc;
          const double iCapBe = alpha * qbe - (a1 * g_nr_semi.b_qbe_prev[q] - a2 * g_nr_semi.b_qbe_prev2[q] + b1 * g_nr_semi.b_ibe_prev[q]);
          const double gCapBc = alpha * cbc;
          const double iCapBc = alpha * qbc - (a1 * g_nr_semi.b_qbc_prev[q] - a2 * g_nr_semi.b_qbc_prev2[q] + b1 * g_nr_semi.b_ibc_prev[q]);
          gbe += gCapBe;
          gbc += gCapBc;
          ieqBe += pol * (iCapBe - gCapBe * vbe - gbeBc * vbc);
          ieqBc += pol * (iCapBc - gCapBc * vbc);
        }
        bValid[q] = 1;
        bCV[2 * q] = vbe;
        bCV[2 * q + 1] = vbc;
        bCStamp[bo] = gbe;
        bCStamp[bo + 1] = gbc;
        bCStamp[bo + 2] = gm;
        bCStamp[bo + 3] = gmr;
        bCStamp[bo + 4] = ieqBe;
        bCStamp[bo + 5] = ieqBc;
        bCStamp[bo + 6] = ieqCe;
        bCStamp[bo + 7] = gbeBc;
        if (!fullRestamp) {
          gbe -= oldGbe; gbc -= oldGbc; gm -= oldGm; gmr -= oldGmr;
          ieqBe -= oldIeqBe; ieqBc -= oldIeqBc; ieqCe -= oldIeqCe;
          gbeBc -= oldGbeBc;
        }
      }
      const int* bs = g_nr_semi.b_ax_slots.data() + o;
      const double gmNet = gm - gmr;
      if (bs[0] >= 0) Ax[bs[0]] += gbe + gbc + gbeBc;
      if (bs[1] >= 0) Ax[bs[1]] += gbe + gm;
      if (bs[2] >= 0) Ax[bs[2]] += gbc + gmr;
      if (bs[3] >= 0) Ax[bs[3]] -= gbe;
      if (bs[4] >= 0) Ax[bs[4]] -= gbe + gmNet + gbeBc;
      if (bs[5] >= 0) Ax[bs[5]] -= gbc + gbeBc;
      if (bs[6] >= 0) Ax[bs[6]] += gmNet - gbc;
      if (bs[7] >= 0) Ax[bs[7]] -= gm;
      if (bs[8] >= 0) Ax[bs[8]] += gbeBc - gmr;
      const int bIdx = g_nr_semi.b_b[q];
      const int eIdx = g_nr_semi.b_e[q];
      const int cIdx = g_nr_semi.b_c[q];
      if (bIdx >= 0) work_z[bIdx] -= ieqBe + ieqBc;
      if (eIdx >= 0) work_z[eIdx] += ieqBe + ieqCe;
      if (cIdx >= 0) work_z[cIdx] += ieqBc - ieqCe;
    }

    // 3. Level-1 MOSFETs (DC + Meyer/overlap/depletion dynamic caps)
    for (int m = 0, baseM = 0, mo = 0, o = 0; m < nm; ++m, baseM += 5, mo += 14, o += 16) {
      const bool hasCap = g_nr_semi.m_has_cap[m] == 1;
      const double vgsIn = cur_vm[baseM];
      const double vdsIn = cur_vm[baseM + 1];
      const double vsbIn = (has_gamma || hasCap) ? cur_vm[baseM + 2] : 0.0;
      const bool hasBd = g_nr_semi.m_has_bd[m] == 1;
      const bool hasBs = g_nr_semi.m_has_bs[m] == 1;
      const double vbd = (hasBd || hasCap) ? cur_vm[baseM + 3] : 0.0;
      const double vbs = (hasBs || hasCap) ? cur_vm[baseM + 4] : 0.0;

      double gm, gds, gmb, ieq, gbd, ieqBd, gbs, ieqBs;
      double gGs, ieqGs, gGd, ieqGd, gGb, ieqGb;
      bool canBypass = false;
      if (mValid[m] == 1) {
        const bool checkSb = has_gamma || hasCap;
        const bool checkBd = hasBd || hasCap;
        const bool checkBs = hasBs || hasCap;
        const double dvgs = vgsIn - mCV[baseM];
        const double dvds = vdsIn - mCV[baseM + 1];
        const double dvsb = checkSb ? (vsbIn - mCV[baseM + 2]) : 0.0;
        const double dvbd = checkBd ? (vbd - mCV[baseM + 3]) : 0.0;
        const double dvbs = checkBs ? (vbs - mCV[baseM + 4]) : 0.0;
        if (std::fabs(dvgs) <= 1e-5 * std::max(std::fabs(vgsIn), std::fabs(mCV[baseM])) + 1e-7 &&
            std::fabs(dvds) <= 1e-5 * std::max(std::fabs(vdsIn), std::fabs(mCV[baseM + 1])) + 1e-7 &&
            (!checkSb || std::fabs(dvsb) <= 1e-5 * std::max(std::fabs(vsbIn), std::fabs(mCV[baseM + 2])) + 1e-7) &&
            (!checkBd || std::fabs(dvbd) <= 1e-5 * std::max(std::fabs(vbd), std::fabs(mCV[baseM + 3])) + 1e-7) &&
            (!checkBs || std::fabs(dvbs) <= 1e-5 * std::max(std::fabs(vbs), std::fabs(mCV[baseM + 4])) + 1e-7) &&
            ((vdsIn < 0.0) == (mCV[baseM + 1] < 0.0))) {
          const double cVov = mCVov[m];
          const double gam = has_gamma ? g_nr_semi.m_gamma[m] : 0.0;
          bool safeBody = true;
          double dvthBound = 0.0;
          if (gam > 0.0) {
            const bool cRev = mCV[baseM + 1] < 0.0;
            const double cVsbEff = cRev ? (mCV[baseM + 2] + mCV[baseM + 1]) : mCV[baseM + 2];
            const double nVsbEff = cRev ? (vsbIn + vdsIn) : vsbIn;
            const double cArg = g_nr_semi.m_phi[m] + cVsbEff;
            const double nArg = g_nr_semi.m_phi[m] + nVsbEff;
            const double minArg = std::min(cArg, nArg);
            const double maxArg = std::max(cArg, nArg);
            if (maxArg <= 0.01) safeBody = true;
            else if (minArg > 0.01) {
              safeBody = true;
              dvthBound = (gam / (2.0 * std::sqrt(minArg))) * std::fabs(nVsbEff - cVsbEff);
            } else safeBody = false;
          }
          const double vStep = std::fabs(dvgs) + std::fabs(dvds) + dvthBound;
          const bool safeVov = safeBody && std::fabs(cVov) > 1e-3 && vStep < 0.25 * std::fabs(cVov);
          const double cVdsAbs = std::fabs(mCV[baseM + 1]);
          const bool safeSat = (cVov <= 0.0) || (std::fabs(cVdsAbs - cVov) > 1e-3 && vStep < 0.25 * std::fabs(cVdsAbs - cVov));
          if (safeVov && safeSat) {
            const double dIdEst = std::fabs(mCStamp[mo] * dvgs + mCStamp[mo + 1] * dvds - mCStamp[mo + 2] * dvsb);
            const double idTol = 1e-5 * std::fabs(mCIdd[m]) + 1e-12;
            const bool safeBd = !(hasBd || (hasCap && alpha > 0.0)) || (std::fabs(mCStamp[mo + 4] * dvbd) <= 1e-12);
            const bool safeBs = !(hasBs || (hasCap && alpha > 0.0)) || (std::fabs(mCStamp[mo + 6] * dvbs) <= 1e-12);
            bool safeGateCaps = true;
            if (hasCap && alpha > 0.0) {
              const double dvgd = dvgs - dvds;
              const double dvgb = dvgs - dvbs;
              safeGateCaps =
                (std::fabs(mCStamp[mo + 8] * dvgs) <= 1e-12) &&
                (std::fabs(mCStamp[mo + 10] * dvgd) <= 1e-12) &&
                (std::fabs(mCStamp[mo + 12] * dvgb) <= 1e-12);
            }
            if (dIdEst <= idTol && safeBd && safeBs && safeGateCaps) canBypass = true;
          }
        }
      }
      if (canBypass) {
        if (!fullRestamp) continue;
        gm = mCStamp[mo]; gds = mCStamp[mo + 1]; gmb = mCStamp[mo + 2]; ieq = mCStamp[mo + 3];
        gbd = mCStamp[mo + 4]; ieqBd = mCStamp[mo + 5]; gbs = mCStamp[mo + 6]; ieqBs = mCStamp[mo + 7];
        gGs = mCStamp[mo + 8]; ieqGs = mCStamp[mo + 9]; gGd = mCStamp[mo + 10]; ieqGd = mCStamp[mo + 11];
        gGb = mCStamp[mo + 12]; ieqGb = mCStamp[mo + 13];
      } else {
        if (!fullRestamp) axDirtyIncremental = true;
        const double oldGm = fullRestamp ? 0.0 : mCStamp[mo];
        const double oldGds = fullRestamp ? 0.0 : mCStamp[mo + 1];
        const double oldGmb = fullRestamp ? 0.0 : mCStamp[mo + 2];
        const double oldIeq = fullRestamp ? 0.0 : mCStamp[mo + 3];
        const double oldGbd = fullRestamp ? 0.0 : mCStamp[mo + 4];
        const double oldIeqBd = fullRestamp ? 0.0 : mCStamp[mo + 5];
        const double oldGbs = fullRestamp ? 0.0 : mCStamp[mo + 6];
        const double oldIeqBs = fullRestamp ? 0.0 : mCStamp[mo + 7];
        const double oldGGs = fullRestamp ? 0.0 : mCStamp[mo + 8];
        const double oldIeqGs = fullRestamp ? 0.0 : mCStamp[mo + 9];
        const double oldGGd = fullRestamp ? 0.0 : mCStamp[mo + 10];
        const double oldIeqGd = fullRestamp ? 0.0 : mCStamp[mo + 11];
        const double oldGGb = fullRestamp ? 0.0 : mCStamp[mo + 12];
        const double oldIeqGb = fullRestamp ? 0.0 : mCStamp[mo + 13];

        const bool rev = vdsIn < 0.0;
        const double vds = rev ? -vdsIn : vdsIn;
        const double vgs = rev ? vgsIn - vdsIn : vgsIn;
        const double vsb = rev ? vsbIn + vdsIn : vsbIn;
        double vth = g_nr_semi.m_vto0[m];
        double dvthDvsb = 0.0;
        if (has_gamma) {
          const double gam = g_nr_semi.m_gamma[m];
          if (gam > 0.0) {
            const double rawArg = g_nr_semi.m_phi[m] + vsb;
            const bool clamped = rawArg <= 0.01;
            const double sArg = std::sqrt(clamped ? 0.01 : rawArg);
            if (vsb != 0.0) vth += gam * (sArg - g_nr_semi.m_sqrt_phi[m]);
            dvthDvsb = clamped ? 0.0 : gam / (2.0 * sArg);
          }
        }
        const double vov = vgs - vth;
        double idd = 0.0; gm = 0.0; gds = 0.0;
        if (vov > 0.0) {
          const double beta = g_nr_semi.m_beta[m];
          const double lam = g_nr_semi.m_lam[m];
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
          idd = -idd; gm = -gmOrig; gds = gds + gmOrig + gmb; gmb = -gmb;
        }
        const double pol = g_nr_semi.m_pol[m];
        ieq = pol * (idd - gm * vgsIn - gds * vdsIn + gmb * vsbIn);
        gbd = 0.0; ieqBd = 0.0; gbs = 0.0; ieqBs = 0.0;
        if (hasBd) {
          const double isat = g_nr_semi.m_isat[m];
          const double vtM = g_nr_semi.m_vt[m];
          const double argBd = vbd / vtM;
          double exBd;
          if (argBd < -40.0) { exBd = 0.0; gbd = 1e-12; }
          else if (argBd > 80.0) { exBd = EXP_P80 * (1.0 + argBd - 80.0); gbd = (isat / vtM) * EXP_P80 + 1e-12; }
          else { exBd = std::exp(argBd); gbd = (isat / vtM) * exBd + 1e-12; }
          ieqBd = pol * (isat * (exBd - 1.0) + 1e-12 * vbd - gbd * vbd);
        }
        if (hasBs) {
          const double isat = g_nr_semi.m_isat[m];
          const double vtM = g_nr_semi.m_vt[m];
          const double argBs = vbs / vtM;
          double exBs;
          if (argBs < -40.0) { exBs = 0.0; gbs = 1e-12; }
          else if (argBs > 80.0) { exBs = EXP_P80 * (1.0 + argBs - 80.0); gbs = (isat / vtM) * EXP_P80 + 1e-12; }
          else { exBs = std::exp(argBs); gbs = (isat / vtM) * exBs + 1e-12; }
          ieqBs = pol * (isat * (exBs - 1.0) + 1e-12 * vbs - gbs * vbs);
        }
        gGs = 0.0; ieqGs = 0.0; gGd = 0.0; ieqGd = 0.0; gGb = 0.0; ieqGb = 0.0;
        if (alpha > 0.0 && hasCap) {
          const MosCapEval nowC = nr_eval_mos_caps(m, vgsIn, vdsIn, vsbIn, vbd, vbs);
          const double cgsEff = 0.5 * (nowC.cgs + g_nr_semi.m_cgs_prev[m]);
          const double cgdEff = 0.5 * (nowC.cgd + g_nr_semi.m_cgd_prev[m]);
          const double cgbEff = 0.5 * (nowC.cgb + g_nr_semi.m_cgb_prev[m]);
          gGs = cgsEff * alpha;
          ieqGs = -gGs * g_nr_semi.m_vgs_prev[m] - a2 * g_nr_semi.m_dqgs_prev[m] - b1 * g_nr_semi.m_igs_prev[m];
          gGd = cgdEff * alpha;
          ieqGd = -gGd * g_nr_semi.m_vgd_prev[m] - a2 * g_nr_semi.m_dqgd_prev[m] - b1 * g_nr_semi.m_igd_prev[m];
          gGb = cgbEff * alpha;
          ieqGb = -gGb * g_nr_semi.m_vgb_prev[m] - a2 * g_nr_semi.m_dqgb_prev[m] - b1 * g_nr_semi.m_igb_prev[m];
          const double gBdCap = nowC.cbd * alpha;
          const double iBdCap = alpha * nowC.qbd - (a1 * g_nr_semi.m_qbd_prev[m] - a2 * g_nr_semi.m_qbd_prev2[m] + b1 * g_nr_semi.m_ibd_prev[m]);
          gbd += gBdCap;
          ieqBd += pol * (iBdCap - gBdCap * vbd);
          const double gBsCap = nowC.cbs * alpha;
          const double iBsCap = alpha * nowC.qbs - (a1 * g_nr_semi.m_qbs_prev[m] - a2 * g_nr_semi.m_qbs_prev2[m] + b1 * g_nr_semi.m_ibs_prev[m]);
          gbs += gBsCap;
          ieqBs += pol * (iBsCap - gBsCap * vbs);
        }
        mValid[m] = 1;
        mCV[baseM] = vgsIn; mCV[baseM + 1] = vdsIn; mCV[baseM + 2] = vsbIn; mCV[baseM + 3] = vbd; mCV[baseM + 4] = vbs;
        mCStamp[mo] = gm; mCStamp[mo + 1] = gds; mCStamp[mo + 2] = gmb; mCStamp[mo + 3] = ieq;
        mCStamp[mo + 4] = gbd; mCStamp[mo + 5] = ieqBd; mCStamp[mo + 6] = gbs; mCStamp[mo + 7] = ieqBs;
        mCStamp[mo + 8] = gGs; mCStamp[mo + 9] = ieqGs; mCStamp[mo + 10] = gGd; mCStamp[mo + 11] = ieqGd;
        mCStamp[mo + 12] = gGb; mCStamp[mo + 13] = ieqGb;
        mCVov[m] = vov; mCIdd[m] = idd;
        if (!fullRestamp) {
          gm -= oldGm; gds -= oldGds; gmb -= oldGmb; ieq -= oldIeq;
          gbd -= oldGbd; ieqBd -= oldIeqBd; gbs -= oldGbs; ieqBs -= oldIeqBs;
          gGs -= oldGGs; ieqGs -= oldIeqGs; gGd -= oldGGd; ieqGd -= oldIeqGd;
          gGb -= oldGGb; ieqGb -= oldIeqGb;
        }
      }
      const int* ms = g_nr_semi.m_ax_slots.data() + o;
      const double gSum = gm + gds + gmb;
      if (ms[0] >= 0) Ax[ms[0]] += gds + gbd + gGd;
      if (ms[1] >= 0) Ax[ms[1]] += gm - gGd;
      if (ms[3] >= 0) Ax[ms[3]] -= gSum;
      if (ms[4] >= 0) Ax[ms[4]] += gSum + gbs + gGs;
      if (ms[5] >= 0) Ax[ms[5]] -= gm + gGs;
      if (ms[7] >= 0) Ax[ms[7]] -= gds;
      if (gmb != 0.0 || gbd != 0.0 || gbs != 0.0 || gGb != 0.0) {
        if (ms[2] >= 0) Ax[ms[2]] += gmb - gbd;
        if (ms[6] >= 0) Ax[ms[6]] -= gmb + gbs;
        if (ms[8] >= 0) Ax[ms[8]] += gbd + gbs + gGb;
        if (ms[9] >= 0) Ax[ms[9]] -= gbd;
        if (ms[10] >= 0) Ax[ms[10]] -= gbs;
      }
      if (hasCap) {
        if (ms[11] >= 0) Ax[ms[11]] += gGs + gGd + gGb;
        if (ms[12] >= 0) Ax[ms[12]] -= gGd;
        if (ms[13] >= 0) Ax[ms[13]] -= gGs;
        if (ms[14] >= 0) Ax[ms[14]] -= gGb;
        if (ms[15] >= 0) Ax[ms[15]] -= gGb;
      }
      const int gIdx = g_nr_semi.m_g[m];
      const int dIdx = g_nr_semi.m_d[m];
      const int sIdx = g_nr_semi.m_s[m];
      const int bIdx = g_nr_semi.m_b[m];
      if (hasCap && gIdx >= 0) work_z[gIdx] -= ieqGs + ieqGd + ieqGb;
      if (dIdx >= 0) work_z[dIdx] += ieqBd - ieq + ieqGd;
      if (sIdx >= 0) work_z[sIdx] += ieq + ieqBs + ieqGs;
      if (bIdx >= 0 && (ieqBd != 0.0 || ieqBs != 0.0 || ieqGb != 0.0)) work_z[bIdx] += ieqGb - ieqBd - ieqBs;
    }

    if (fullRestamp && gmin > 0.0) {
      for (int i = 0; i < n_nodes; ++i) {
        if (diagSlots[i] >= 0) Ax[diagSlots[i]] += gmin;
      }
    }

    // Factor + Solve + Residual check
    bool used_refactor = false;
    bool need_full = (g_num_r == nullptr);
    if (!need_full) {
      klu_refactor(g_kr.Ap.data(), g_kr.Ai.data(), Ax, g_sym_r, g_num_r, &g_common_r);
      if (g_common_r.status != KLU_OK) {
        need_full = true;
      } else {
        klu_rcond(g_sym_r, g_num_r, &g_common_r);
        if (g_common_r.status != KLU_OK || !(g_common_r.rcond > 1e-12)) need_full = true;
        else used_refactor = true;
      }
    }
    if (need_full) {
      if (g_num_r) { klu_free_numeric(&g_num_r, &g_common_r); g_num_r = nullptr; }
      g_num_r = klu_factor(g_kr.Ap.data(), g_kr.Ai.data(), Ax, g_sym_r, &g_common_r);
      if (!klu_r_ok()) {
        const bool isSingular = (g_common_r.status == KLU_SINGULAR);
        if (g_num_r) { klu_free_numeric(&g_num_r, &g_common_r); g_num_r = nullptr; }
        if (axDirtyIncremental) {
          forceFullRestamp = true;
          if (iter + 1 >= iterLimit && iterLimit == max_iters) iterLimit = max_iters + 1;
          continue;
        }
        clear_all_caches();
        g_status = isSingular ? 1 : 6;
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
        const bool isSingular = (g_common_r.status == KLU_SINGULAR);
        if (g_num_r) { klu_free_numeric(&g_num_r, &g_common_r); g_num_r = nullptr; }
        if (axDirtyIncremental) {
          forceFullRestamp = true;
          if (iter + 1 >= iterLimit && iterLimit == max_iters) iterLimit = max_iters + 1;
          continue;
        }
        clear_all_caches();
        g_status = isSingular ? 1 : 6;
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
      clear_all_caches();
      g_status = 6;
      return 0;
    }

    // Update Diode, BJT, and MOSFET states + compute jDelta
    double jDelta = 0.0;
    bool regionChanged = false;
    for (int d = 0; d < nd; ++d) {
      const int aIdx = g_nr_semi.d_a[d];
      const int cIdx = g_nr_semi.d_c[d];
      const double raw = (aIdx >= 0 ? out_x[aIdx] : 0.0) - (cIdx >= 0 ? out_x[cIdx] : 0.0);
      const double prev = cur_vd[d];
      double lim = nr_limit_diode(raw, prev, g_nr_semi.d_nvt[d], g_nr_semi.d_vcrit[d], g_nr_semi.d_bv[d], g_nr_semi.d_vcrit_bv[d]);
      if (conservative) lim = nr_limit(lim, prev, 0.2);
      nxt_vd[d] = lim;
      const double diff = std::fabs(lim - prev);
      if (!std::isfinite(diff)) jDelta = INFINITY;
      else if (diff > jDelta) jDelta = diff;
    }
    for (int q = 0; q < nb; ++q) {
      const int bIdx = g_nr_semi.b_b[q];
      const int eIdx = g_nr_semi.b_e[q];
      const int cIdx = g_nr_semi.b_c[q];
      const double pol = g_nr_semi.b_pol[q];
      const double vbVal = bIdx >= 0 ? out_x[bIdx] : 0.0;
      const double rawBe = pol * (vbVal - (eIdx >= 0 ? out_x[eIdx] : 0.0));
      const double rawBc = pol * (vbVal - (cIdx >= 0 ? out_x[cIdx] : 0.0));
      const double prevBe = cur_vb[2 * q];
      const double prevBc = cur_vb[2 * q + 1];
      double limBe = nr_pnjlim(rawBe, prevBe, g_nr_semi.b_vtf[q], g_nr_semi.b_vcrit[q]);
      double limBc = nr_pnjlim(rawBc, prevBc, g_nr_semi.b_vtr[q], g_nr_semi.b_vcrit[q]);
      if (conservative) {
        limBe = nr_limit(limBe, prevBe, 0.12);
        limBc = nr_limit(limBc, prevBc, 0.12);
      }
      nxt_vb[2 * q] = limBe;
      nxt_vb[2 * q + 1] = limBc;
      const double d1 = std::fabs(limBe - prevBe);
      const double d2 = std::fabs(limBc - prevBc);
      if (!std::isfinite(d1) || !std::isfinite(d2)) jDelta = INFINITY;
      else {
        if (d1 > jDelta) jDelta = d1;
        if (d2 > jDelta) jDelta = d2;
      }
    }
    for (int m = 0, baseM = 0; m < nm; ++m, baseM += 5) {
      const int sIdx = g_nr_semi.m_s[m];
      const int dIdx = g_nr_semi.m_d[m];
      const int gIdx = g_nr_semi.m_g[m];
      const double pol = g_nr_semi.m_pol[m];
      const double vsVal = sIdx >= 0 ? out_x[sIdx] : 0.0;
      const double vdVal = dIdx >= 0 ? out_x[dIdx] : 0.0;
      const double rawGs = pol * ((gIdx >= 0 ? out_x[gIdx] : 0.0) - vsVal);
      const double rawDs = pol * (vdVal - vsVal);
      const double prevGs = cur_vm[baseM];
      const double prevDs = cur_vm[baseM + 1];
      double limGs = nr_fetlim(rawGs, prevGs, g_nr_semi.m_vto0[m]);
      double limDs = nr_limit_vds(rawDs, prevDs);
      if (conservative) {
        limGs = nr_limit(limGs, prevGs, 0.25);
        limDs = nr_limit(limDs, prevDs, 0.35);
      }
      nxt_vm[baseM] = limGs;
      nxt_vm[baseM + 1] = limDs;
      const double d1 = std::fabs(limGs - prevGs);
      const double d2 = std::fabs(limDs - prevDs);
      if (!std::isfinite(d1) || !std::isfinite(d2)) jDelta = INFINITY;
      else {
        if (d1 > jDelta) jDelta = d1;
        if (d2 > jDelta) jDelta = d2;
      }
      const bool hasBd = g_nr_semi.m_has_bd[m] == 1;
      const bool hasBs = g_nr_semi.m_has_bs[m] == 1;
      double limSb = cur_vm[baseM + 2];
      if (need_sb || hasBd || hasBs) {
        const int bIdx = g_nr_semi.m_b[m];
        const double vbVal = bIdx >= 0 ? out_x[bIdx] : 0.0;
        if (need_sb) {
          limSb = nr_limit(pol * (vsVal - vbVal), cur_vm[baseM + 2], 1.0);
          nxt_vm[baseM + 2] = limSb;
          if (g_nr_semi.m_gamma[m] > 0.0) {
            const double d3 = std::fabs(limSb - cur_vm[baseM + 2]);
            if (!std::isfinite(d3)) jDelta = INFINITY;
            else if (d3 > jDelta) jDelta = d3;
          }
        } else nxt_vm[baseM + 2] = cur_vm[baseM + 2];
        if (hasBd) {
          double limBd = nr_pnjlim(pol * (vbVal - vdVal), cur_vm[baseM + 3], g_nr_semi.m_vt[m], g_nr_semi.m_vcrit[m]);
          if (conservative) limBd = nr_limit(limBd, cur_vm[baseM + 3], 0.2);
          nxt_vm[baseM + 3] = limBd;
          const double d4 = std::fabs(limBd - cur_vm[baseM + 3]);
          if (!std::isfinite(d4)) jDelta = INFINITY;
          else if (d4 > jDelta) jDelta = d4;
        } else if (m_has_any_cap) {
          nxt_vm[baseM + 3] = pol * (vbVal - vdVal);
        } else nxt_vm[baseM + 3] = cur_vm[baseM + 3];
        if (hasBs) {
          double limBs = nr_pnjlim(pol * (vbVal - vsVal), cur_vm[baseM + 4], g_nr_semi.m_vt[m], g_nr_semi.m_vcrit[m]);
          if (conservative) limBs = nr_limit(limBs, cur_vm[baseM + 4], 0.2);
          nxt_vm[baseM + 4] = limBs;
          const double d5 = std::fabs(limBs - cur_vm[baseM + 4]);
          if (!std::isfinite(d5)) jDelta = INFINITY;
          else if (d5 > jDelta) jDelta = d5;
        } else if (m_has_any_cap) {
          nxt_vm[baseM + 4] = pol * (vbVal - vsVal);
        } else nxt_vm[baseM + 4] = cur_vm[baseM + 4];
      } else {
        nxt_vm[baseM + 2] = cur_vm[baseM + 2];
        nxt_vm[baseM + 3] = cur_vm[baseM + 3];
        nxt_vm[baseM + 4] = cur_vm[baseM + 4];
      }
      if (!regionChanged) {
        const bool nextRev = limDs < 0.0;
        if ((prevDs < 0.0) != nextRev) regionChanged = true;
        else {
          const double nextVgs = nextRev ? (limGs - limDs) : limGs;
          double nextVth = g_nr_semi.m_vto0[m];
          if (has_gamma && g_nr_semi.m_gamma[m] > 0.0) {
            const double nextVsb = nextRev ? (limSb + limDs) : limSb;
            if (nextVsb != 0.0) {
              const double rawArg = g_nr_semi.m_phi[m] + nextVsb;
              nextVth += g_nr_semi.m_gamma[m] * (std::sqrt(rawArg <= 0.01 ? 0.01 : rawArg) - g_nr_semi.m_sqrt_phi[m]);
            }
          }
          if ((mCVov[m] <= 0.0) != ((nextVgs - nextVth) <= 0.0)) regionChanged = true;
        }
      }
    }

    const double jTol = (alpha == 0.0 && a1 == 0.0 && a2 == 0.0 && b1 == 0.0) ? 1e-8 : 1e-6;
    bool nodeConverged = !regionChanged && std::isfinite(jDelta) && (jDelta < jTol);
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

    // VACASK / SPICE3 DEVconvTest: KCL current residual check across all diodes, BJTs, and MOSFETs
    if (nodeConverged) {
      for (int d = 0; d < nd; ++d) {
        const double vNew = nxt_vd[d];
        if (dValid[d] == 1 && vNew == dCV[d]) continue;
        const double gd = dCStamp[2 * d];
        const double ieq = dCStamp[2 * d + 1];
        const double idPred = gd * vNew + ieq;

        const double nvt = g_nr_semi.d_nvt[d];
        const double arg = vNew / nvt;
        const double ex = arg > 80.0 ? (EXP_P80 * (1.0 + arg - 80.0)) : (arg < -80.0 ? EXP_M80 : std::exp(arg));
        const double idFwd = g_nr_semi.d_isat[d] * (ex - 1.0);
        double idActual = idFwd + 1e-12 * vNew;
        const double bv = g_nr_semi.d_bv[d];
        if (bv > 0.0) {
          const double bvArg = -(vNew + bv) / nvt;
          const double ebv = bvArg > 60.0 ? (EXP_P60 * (1.0 + bvArg - 60.0)) : (bvArg < -60.0 ? EXP_M60 : std::exp(bvArg));
          idActual -= g_nr_semi.d_ibv[d] * ebv;
        }
        if (alpha > 0.0 && g_nr_semi.d_has_cap[d]) {
          double depQ = 0.0, depC = 0.0;
          nr_eval_depl(
            vNew, g_nr_semi.d_cjo[d], g_nr_semi.d_vj[d], g_nr_semi.d_mj[d],
            g_nr_semi.d_fcpb[d], g_nr_semi.d_f1[d], g_nr_semi.d_qfcpb[d],
            g_nr_semi.d_f2[d], g_nr_semi.d_f3[d], depQ, depC);
          const double qNow = g_nr_semi.d_tt[d] * idFwd + depQ;
          idActual += alpha * qNow - (a1 * g_nr_semi.d_q_prev[d] - a2 * g_nr_semi.d_q_prev2[d] + b1 * g_nr_semi.d_i_prev[d]);
        }
        const double err = std::fabs(idActual - idPred);
        const double tol = 1e-3 * std::max(std::fabs(idActual), std::fabs(idPred)) + 1e-12;
        if (!std::isfinite(err) || err > tol) {
          dValid[d] = 0;
          nodeConverged = false;
          break;
        }
      }
    }
    if (nodeConverged) {
      for (int q = 0, bo = 0; q < nb; ++q, bo += 8) {
        const double vbeNew = nxt_vb[2 * q];
        const double vbcNew = nxt_vb[2 * q + 1];
        if (bValid[q] == 1 && vbeNew == bCV[2 * q] && vbcNew == bCV[2 * q + 1]) continue;
        const double pol = g_nr_semi.b_pol[q];
        const double gbe = bCStamp[bo];
        const double gbc = bCStamp[bo + 1];
        const double gm = bCStamp[bo + 2];
        const double gmr = bCStamp[bo + 3];
        const double gbeBc = bCStamp[bo + 7];
        const double ibePred = gbe * vbeNew + gbeBc * vbcNew + pol * bCStamp[bo + 4];
        const double ibcPred = gbc * vbcNew + pol * bCStamp[bo + 5];
        const double iCePred = gm * vbeNew - gmr * vbcNew + pol * bCStamp[bo + 6];

        const BjtGpEval gpNew = nr_eval_bjt_gp(q, vbeNew, vbcNew, BJT_E_MAX, BJT_E_MIN);
        double ibeActual = gpNew.ibe;
        double ibcActual = gpNew.ibc;
        if (alpha > 0.0 && g_nr_semi.b_has_cap[q]) {
          double qbe, cbe, cbeBc, qbc, cbc;
          nr_eval_bjt_cap(q, vbeNew, vbcNew, gpNew.ifwd, gpNew.irev, 0.0, 0.0, qbe, cbe, cbeBc, qbc, cbc);
          ibeActual += alpha * qbe - (a1 * g_nr_semi.b_qbe_prev[q] - a2 * g_nr_semi.b_qbe_prev2[q] + b1 * g_nr_semi.b_ibe_prev[q]);
          ibcActual += alpha * qbc - (a1 * g_nr_semi.b_qbc_prev[q] - a2 * g_nr_semi.b_qbc_prev2[q] + b1 * g_nr_semi.b_ibc_prev[q]);
        }
        const double errBe = std::fabs(ibeActual - ibePred);
        const double errBc = std::fabs(ibcActual - ibcPred);
        const double errCe = std::fabs(gpNew.iCe - iCePred);
        if (!std::isfinite(errBe) || errBe > 1e-3 * std::max(std::fabs(ibeActual), std::fabs(ibePred)) + 1e-12 ||
            !std::isfinite(errBc) || errBc > 1e-3 * std::max(std::fabs(ibcActual), std::fabs(ibcPred)) + 1e-12 ||
            !std::isfinite(errCe) || errCe > 1e-3 * std::max(std::fabs(gpNew.iCe), std::fabs(iCePred)) + 1e-12) {
          bValid[q] = 0;
          nodeConverged = false;
          break;
        }
      }
    }
    if (nodeConverged) {
      for (int m = 0, baseM = 0, mo = 0; m < nm; ++m, baseM += 5, mo += 14) {
        const double vgsNew = nxt_vm[baseM];
        const double vdsNew = nxt_vm[baseM + 1];
        const double vsbNew = nxt_vm[baseM + 2];
        const double vbdNew = nxt_vm[baseM + 3];
        const double vbsNew = nxt_vm[baseM + 4];
        const bool hasCap = g_nr_semi.m_has_cap[m] == 1;
        const bool hasBdCap = alpha > 0.0 && hasCap && g_nr_semi.m_czbd[m] > 0.0;
        const bool hasBsCap = alpha > 0.0 && hasCap && g_nr_semi.m_czbs[m] > 0.0;
        const bool chChanged = (mValid[m] != 1) || (vgsNew != mCV[baseM] || vdsNew != mCV[baseM + 1] || vsbNew != mCV[baseM + 2]);
        const bool bdChanged = (g_nr_semi.m_has_bd[m] != 0 || hasBdCap) && ((mValid[m] != 1) || vbdNew != mCV[baseM + 3]);
        const bool bsChanged = (g_nr_semi.m_has_bs[m] != 0 || hasBsCap) && ((mValid[m] != 1) || vbsNew != mCV[baseM + 4]);
        if (!chChanged && !bdChanged && !bsChanged) continue;
        const double pol = g_nr_semi.m_pol[m];
        if (chChanged) {
          const double idPred = mCStamp[mo] * vgsNew + mCStamp[mo + 1] * vdsNew - mCStamp[mo + 2] * vsbNew + pol * mCStamp[mo + 3];
          const bool rev = vdsNew < 0.0;
          const double vds = rev ? -vdsNew : vdsNew;
          const double vgs = rev ? vgsNew - vdsNew : vgsNew;
          const double vsb = rev ? vsbNew + vdsNew : vsbNew;
          double vth = g_nr_semi.m_vto0[m];
          if (has_gamma && g_nr_semi.m_gamma[m] > 0.0 && vsb != 0.0) {
            const double rawArg = g_nr_semi.m_phi[m] + vsb;
            vth += g_nr_semi.m_gamma[m] * (std::sqrt(rawArg <= 0.01 ? 0.01 : rawArg) - g_nr_semi.m_sqrt_phi[m]);
          }
          const double vov = vgs - vth;
          double idActual = 0.0;
          if (vov > 0.0) {
            const double onePlusLam = 1.0 + g_nr_semi.m_lam[m] * vds;
            idActual = g_nr_semi.m_beta[m] * (vds < vov ? (vov * vds - 0.5 * vds * vds) : (0.5 * vov * vov)) * onePlusLam;
          }
          if (rev) idActual = -idActual;
          const double err = std::fabs(idActual - idPred);
          if (!std::isfinite(err) || err > 1e-3 * std::max(std::fabs(idActual), std::fabs(idPred)) + 1e-12) {
            mValid[m] = 0; nodeConverged = false; break;
          }
        }
        if (bdChanged) {
          const double ibdPred = mCStamp[mo + 4] * vbdNew + pol * mCStamp[mo + 5];
          double ibdActual = 0.0;
          if (g_nr_semi.m_has_bd[m] != 0) {
            const double argBd = vbdNew / g_nr_semi.m_vt[m];
            const double exBd = argBd < -40.0 ? 0.0 : (argBd > 80.0 ? (EXP_P80 * (1.0 + argBd - 80.0)) : std::exp(argBd));
            ibdActual = g_nr_semi.m_isat[m] * (exBd - 1.0) + 1e-12 * vbdNew;
          }
          if (hasBdCap) {
            double cbd = 0.0, qbd = 0.0;
            nr_eval_mos_junc(vbdNew, g_nr_semi.m_czbd[m], g_nr_semi.m_pb[m], g_nr_semi.m_mj[m],
                g_nr_semi.m_fcpb[m], g_nr_semi.m_f1[m], g_nr_semi.m_f2[m], g_nr_semi.m_f3[m], cbd, qbd);
            ibdActual += alpha * qbd - (a1 * g_nr_semi.m_qbd_prev[m] - a2 * g_nr_semi.m_qbd_prev2[m] + b1 * g_nr_semi.m_ibd_prev[m]);
          }
          const double err = std::fabs(ibdActual - ibdPred);
          if (!std::isfinite(err) || err > 1e-3 * std::max(std::fabs(ibdActual), std::fabs(ibdPred)) + 1e-12) {
            mValid[m] = 0; nodeConverged = false; break;
          }
        }
        if (bsChanged) {
          const double ibsPred = mCStamp[mo + 6] * vbsNew + pol * mCStamp[mo + 7];
          double ibsActual = 0.0;
          if (g_nr_semi.m_has_bs[m] != 0) {
            const double argBs = vbsNew / g_nr_semi.m_vt[m];
            const double exBs = argBs < -40.0 ? 0.0 : (argBs > 80.0 ? (EXP_P80 * (1.0 + argBs - 80.0)) : std::exp(argBs));
            ibsActual = g_nr_semi.m_isat[m] * (exBs - 1.0) + 1e-12 * vbsNew;
          }
          if (hasBsCap) {
            double cbs = 0.0, qbs = 0.0;
            nr_eval_mos_junc(vbsNew, g_nr_semi.m_czbs[m], g_nr_semi.m_pb[m], g_nr_semi.m_mj[m],
                g_nr_semi.m_fcpb[m], g_nr_semi.m_f1[m], g_nr_semi.m_f2[m], g_nr_semi.m_f3[m], cbs, qbs);
            ibsActual += alpha * qbs - (a1 * g_nr_semi.m_qbs_prev[m] - a2 * g_nr_semi.m_qbs_prev2[m] + b1 * g_nr_semi.m_ibs_prev[m]);
          }
          const double err = std::fabs(ibsActual - ibsPred);
          if (!std::isfinite(err) || err > 1e-3 * std::max(std::fabs(ibsActual), std::fabs(ibsPred)) + 1e-12) {
            mValid[m] = 0; nodeConverged = false; break;
          }
        }
      }
    }

    std::memcpy(prev_x, out_x, static_cast<size_t>(n_size) * sizeof(double));
    if (nd > 0) std::memcpy(cur_vd, nxt_vd, static_cast<size_t>(nd) * sizeof(double));
    if (nb > 0) std::memcpy(cur_vb, nxt_vb, static_cast<size_t>(nb) * 2 * sizeof(double));
    if (nm > 0) std::memcpy(cur_vm, nxt_vm, static_cast<size_t>(nm) * 5 * sizeof(double));

    if (nodeConverged) {
      if (axDirtyIncremental) {
        // Guard against shared-slot catastrophic cancellation without paying for an extra KLU refactor+solve:
        // rebuild exact Ax and work_z from step_ax/step_z + exact cached CStamp values and verify ||Ax*x - z||_inf.
        std::memcpy(Ax, step_ax, ax_len * sizeof(double));
        std::memcpy(work_z, step_z, static_cast<size_t>(n_size) * sizeof(double));
        for (int d = 0, o = 0; d < nd; ++d, o += 4) {
          const double gd = dCStamp[2 * d];
          const double ieq = dCStamp[2 * d + 1];
          const int* ds = g_nr_semi.d_ax_slots.data() + o;
          if (ds[0] >= 0) Ax[ds[0]] += gd;
          if (ds[1] >= 0) Ax[ds[1]] += gd;
          if (ds[2] >= 0) Ax[ds[2]] -= gd;
          if (ds[3] >= 0) Ax[ds[3]] -= gd;
          const int aIdx = g_nr_semi.d_a[d];
          const int cIdx = g_nr_semi.d_c[d];
          if (aIdx >= 0) work_z[aIdx] -= ieq;
          if (cIdx >= 0) work_z[cIdx] += ieq;
        }
        for (int q = 0, bo = 0, o = 0; q < nb; ++q, bo += 8, o += 9) {
          const double gbe = bCStamp[bo];
          const double gbc = bCStamp[bo + 1];
          const double gm = bCStamp[bo + 2];
          const double gmr = bCStamp[bo + 3];
          const double ieqBe = bCStamp[bo + 4];
          const double ieqBc = bCStamp[bo + 5];
          const double ieqCe = bCStamp[bo + 6];
          const double gbeBc = bCStamp[bo + 7];
          const int* bs = g_nr_semi.b_ax_slots.data() + o;
          const double gmNet = gm - gmr;
          if (bs[0] >= 0) Ax[bs[0]] += gbe + gbc + gbeBc;
          if (bs[1] >= 0) Ax[bs[1]] += gbe + gm;
          if (bs[2] >= 0) Ax[bs[2]] += gbc + gmr;
          if (bs[3] >= 0) Ax[bs[3]] -= gbe;
          if (bs[4] >= 0) Ax[bs[4]] -= gbe + gmNet + gbeBc;
          if (bs[5] >= 0) Ax[bs[5]] -= gbc + gbeBc;
          if (bs[6] >= 0) Ax[bs[6]] += gmNet - gbc;
          if (bs[7] >= 0) Ax[bs[7]] -= gm;
          if (bs[8] >= 0) Ax[bs[8]] += gbeBc - gmr;
          const int bIdx = g_nr_semi.b_b[q];
          const int eIdx = g_nr_semi.b_e[q];
          const int cIdx = g_nr_semi.b_c[q];
          if (bIdx >= 0) work_z[bIdx] -= ieqBe + ieqBc;
          if (eIdx >= 0) work_z[eIdx] += ieqBe + ieqCe;
          if (cIdx >= 0) work_z[cIdx] += ieqBc - ieqCe;
        }
        for (int m = 0, mo = 0, o = 0; m < nm; ++m, mo += 14, o += 16) {
          const bool hasCap = g_nr_semi.m_has_cap[m] == 1;
          const double gm = mCStamp[mo];
          const double gds = mCStamp[mo + 1];
          const double gmb = mCStamp[mo + 2];
          const double ieq = mCStamp[mo + 3];
          const double gbd = mCStamp[mo + 4];
          const double ieqBd = mCStamp[mo + 5];
          const double gbs = mCStamp[mo + 6];
          const double ieqBs = mCStamp[mo + 7];
          const double gGs = mCStamp[mo + 8];
          const double ieqGs = mCStamp[mo + 9];
          const double gGd = mCStamp[mo + 10];
          const double ieqGd = mCStamp[mo + 11];
          const double gGb = mCStamp[mo + 12];
          const double ieqGb = mCStamp[mo + 13];
          const int* ms = g_nr_semi.m_ax_slots.data() + o;
          const double gSum = gm + gds + gmb;
          if (ms[0] >= 0) Ax[ms[0]] += gds + gbd + gGd;
          if (ms[1] >= 0) Ax[ms[1]] += gm - gGd;
          if (ms[3] >= 0) Ax[ms[3]] -= gSum;
          if (ms[4] >= 0) Ax[ms[4]] += gSum + gbs + gGs;
          if (ms[5] >= 0) Ax[ms[5]] -= gm + gGs;
          if (ms[7] >= 0) Ax[ms[7]] -= gds;
          if (gmb != 0.0 || gbd != 0.0 || gbs != 0.0 || gGb != 0.0) {
            if (ms[2] >= 0) Ax[ms[2]] += gmb - gbd;
            if (ms[6] >= 0) Ax[ms[6]] -= gmb + gbs;
            if (ms[8] >= 0) Ax[ms[8]] += gbd + gbs + gGb;
            if (ms[9] >= 0) Ax[ms[9]] -= gbd;
            if (ms[10] >= 0) Ax[ms[10]] -= gbs;
          }
          if (hasCap) {
            if (ms[11] >= 0) Ax[ms[11]] += gGs + gGd + gGb;
            if (ms[12] >= 0) Ax[ms[12]] -= gGd;
            if (ms[13] >= 0) Ax[ms[13]] -= gGs;
            if (ms[14] >= 0) Ax[ms[14]] -= gGb;
            if (ms[15] >= 0) Ax[ms[15]] -= gGb;
          }
          const int gIdx = g_nr_semi.m_g[m];
          const int dIdx = g_nr_semi.m_d[m];
          const int sIdx = g_nr_semi.m_s[m];
          const int bIdx = g_nr_semi.m_b[m];
          if (hasCap && gIdx >= 0) work_z[gIdx] -= ieqGs + ieqGd + ieqGb;
          if (dIdx >= 0) work_z[dIdx] += ieqBd - ieq + ieqGd;
          if (sIdx >= 0) work_z[sIdx] += ieq + ieqBs + ieqGs;
          if (bIdx >= 0 && (ieqBd != 0.0 || ieqBs != 0.0 || ieqGb != 0.0)) work_z[bIdx] += ieqGb - ieqBd - ieqBs;
        }
        if (gmin > 0.0) {
          for (int i = 0; i < n_nodes; ++i) {
            if (diagSlots[i] >= 0) Ax[diagSlots[i]] += gmin;
          }
        }
        axDirtyIncremental = false;
        // Row-wise component residual check: |Ax - b|_i <= abstol_i + tol_ratio * (|A||x| + |b|)_i
        // so low-current / high-impedance KCL rows (abstol=1e-12 A) cannot hide behind ||b||_inf.
        if (static_cast<int>(g_res_acc.size()) < n_size * 2) g_res_acc.resize(static_cast<size_t>(n_size) * 2);
        double* acc = g_res_acc.data();
        double* abs_acc = g_res_acc.data() + n_size;
        std::fill_n(acc, n_size, 0.0);
        std::fill_n(abs_acc, n_size, 0.0);
        const int* Ap = g_kr.Ap.data();
        const int* Ai = g_kr.Ai.data();
        bool exactRowOk = true;
        for (int j = 0; j < n_size; ++j) {
          const double xj = out_x[j];
          if (!std::isfinite(xj)) { exactRowOk = false; break; }
          const double axj = std::fabs(xj);
          const int end = Ap[j + 1];
          for (int k = Ap[j]; k < end; ++k) {
            const int row = Ai[k];
            const double v = Ax[k];
            acc[row] += v * xj;
            abs_acc[row] += std::fabs(v) * axj;
          }
        }
        if (exactRowOk) {
          for (int i = 0; i < n_size; ++i) {
            const double r = std::fabs(acc[i] - work_z[i]);
            if (!std::isfinite(r)) { exactRowOk = false; break; }
            const double abstol = (i < n_nodes) ? 1e-12 : 1e-9;
            const double row_scale = abs_acc[i] + std::fabs(work_z[i]);
            if (r > abstol + tol_ratio * row_scale) { exactRowOk = false; break; }
          }
        }
        if (!exactRowOk) {
          forceFullRestamp = true;
          if (iter + 1 >= iterLimit && iterLimit == max_iters) iterLimit = max_iters + 1;
          continue;
        }
      }
      g_status = 0;
      return 1;
    }
  }
  clear_all_caches();
  g_status = 0;
  return 0;
}

int slu_nr_semi_solve_step(
    const double* step_data_or_null, const double* step_z, const double* init_prev_x,
    const double* v_pred_or_null, double gmin, int max_iters, int conservative, double tol_ratio,
    double alpha, double a1, double a2, double b1,
    double* out_x, int* out_iters) {
  g_nr_semi.has_trial = false;
  nr_mos_clear_trial();
  if (!g_nr_semi.ready || g_nr_semi.pattern_epoch != g_pattern_epoch || !g_nr_semi.has_state) return -1;
  if (!step_z || !init_prev_x || !out_x || !out_iters) return -1;
  if (g_nr_semi.n_size != g_n || !g_sym_r || g_nnz_r <= 0 || !std::isfinite(tol_ratio) || !(tol_ratio > 0.0) || max_iters <= 0 || !std::isfinite(gmin) || gmin < 0.0) return -1;
  if (g_nr_semi.has_any_cap && (!std::isfinite(alpha) || alpha < 0.0 || !std::isfinite(a1) || !std::isfinite(a2) || !std::isfinite(b1))) return -1;

  if (step_data_or_null != nullptr) {
    const int load_rc = nr_semi_load_step_ax(step_data_or_null);
    if (load_rc != 0) return load_rc;
  } else if (!g_nr_semi.step_ax_loaded) {
    return -1;
  }

  const int nd = g_nr_semi.n_diodes;
  const int nb = g_nr_semi.n_bjts;
  const int nm = g_nr_semi.n_mos;
  if (v_pred_or_null != nullptr) {
    for (int d = 0; d < nd; ++d) {
      const int aIdx = g_nr_semi.d_a[d];
      const int cIdx = g_nr_semi.d_c[d];
      const double raw = (aIdx >= 0 ? v_pred_or_null[aIdx] : 0.0) - (cIdx >= 0 ? v_pred_or_null[cIdx] : 0.0);
      g_nr_semi.trial_vd[d] = nr_limit_diode(raw, g_nr_semi.state_vd[d], g_nr_semi.d_nvt[d], g_nr_semi.d_vcrit[d], g_nr_semi.d_bv[d], g_nr_semi.d_vcrit_bv[d]);
    }
    for (int q = 0; q < nb; ++q) {
      const int bIdx = g_nr_semi.b_b[q];
      const int eIdx = g_nr_semi.b_e[q];
      const int cIdx = g_nr_semi.b_c[q];
      const double pol = g_nr_semi.b_pol[q];
      const double vbVal = bIdx >= 0 ? v_pred_or_null[bIdx] : 0.0;
      g_nr_semi.trial_vb[2 * q] = nr_pnjlim(pol * (vbVal - (eIdx >= 0 ? v_pred_or_null[eIdx] : 0.0)), g_nr_semi.state_vb[2 * q], g_nr_semi.b_vtf[q], g_nr_semi.b_vcrit[q]);
      g_nr_semi.trial_vb[2 * q + 1] = nr_pnjlim(pol * (vbVal - (cIdx >= 0 ? v_pred_or_null[cIdx] : 0.0)), g_nr_semi.state_vb[2 * q + 1], g_nr_semi.b_vtr[q], g_nr_semi.b_vcrit[q]);
    }
    const bool has_gamma = g_nr_semi.m_has_any_gamma;
    const bool m_has_any_cap = g_nr_semi.m_has_any_cap;
    const bool need_sb = has_gamma || m_has_any_cap;
    for (int m = 0, baseM = 0; m < nm; ++m, baseM += 5) {
      const int sIdx = g_nr_semi.m_s[m];
      const int dIdx = g_nr_semi.m_d[m];
      const int gIdx = g_nr_semi.m_g[m];
      const double pol = g_nr_semi.m_pol[m];
      const double vsVal = sIdx >= 0 ? v_pred_or_null[sIdx] : 0.0;
      const double vdVal = dIdx >= 0 ? v_pred_or_null[dIdx] : 0.0;
      g_nr_semi.trial_vm[baseM] = nr_fetlim(pol * ((gIdx >= 0 ? v_pred_or_null[gIdx] : 0.0) - vsVal), g_nr_semi.state_vm[baseM], g_nr_semi.m_vto0[m]);
      g_nr_semi.trial_vm[baseM + 1] = nr_limit_vds(pol * (vdVal - vsVal), g_nr_semi.state_vm[baseM + 1]);
      const bool hasBd = g_nr_semi.m_has_bd[m] == 1;
      const bool hasBs = g_nr_semi.m_has_bs[m] == 1;
      if (need_sb || hasBd || hasBs) {
        const int bIdx = g_nr_semi.m_b[m];
        const double vbVal = bIdx >= 0 ? v_pred_or_null[bIdx] : 0.0;
        g_nr_semi.trial_vm[baseM + 2] = need_sb ? nr_limit(pol * (vsVal - vbVal), g_nr_semi.state_vm[baseM + 2], 1.0) : g_nr_semi.state_vm[baseM + 2];
        g_nr_semi.trial_vm[baseM + 3] = hasBd ? nr_pnjlim(pol * (vbVal - vdVal), g_nr_semi.state_vm[baseM + 3], g_nr_semi.m_vt[m], g_nr_semi.m_vcrit[m])
          : (m_has_any_cap ? pol * (vbVal - vdVal) : g_nr_semi.state_vm[baseM + 3]);
        g_nr_semi.trial_vm[baseM + 4] = hasBs ? nr_pnjlim(pol * (vbVal - vsVal), g_nr_semi.state_vm[baseM + 4], g_nr_semi.m_vt[m], g_nr_semi.m_vcrit[m])
          : (m_has_any_cap ? pol * (vbVal - vsVal) : g_nr_semi.state_vm[baseM + 4]);
      } else {
        g_nr_semi.trial_vm[baseM + 2] = g_nr_semi.state_vm[baseM + 2];
        g_nr_semi.trial_vm[baseM + 3] = g_nr_semi.state_vm[baseM + 3];
        g_nr_semi.trial_vm[baseM + 4] = g_nr_semi.state_vm[baseM + 4];
      }
    }
  } else {
    if (nd > 0) std::memcpy(g_nr_semi.trial_vd.data(), g_nr_semi.state_vd.data(), static_cast<size_t>(nd) * sizeof(double));
    if (nb > 0) std::memcpy(g_nr_semi.trial_vb.data(), g_nr_semi.state_vb.data(), static_cast<size_t>(nb) * 2 * sizeof(double));
    if (nm > 0) std::memcpy(g_nr_semi.trial_vm.data(), g_nr_semi.state_vm.data(), static_cast<size_t>(nm) * 5 * sizeof(double));
  }

  g_nr_semi.has_trial = false;
  const int rc = nr_semi_solve_core(step_z, init_prev_x, gmin, max_iters, conservative, tol_ratio, alpha, a1, a2, b1, out_x, out_iters);
  if (rc == 1) {
    g_nr_semi.trial_alpha = alpha;
    g_nr_semi.trial_a1 = a1;
    g_nr_semi.trial_a2 = a2;
    g_nr_semi.trial_b1 = b1;
    g_nr_semi.has_trial = true;
  }
  return rc;
}

void slu_dispose() {
  free_klu_real();
  g_kr = CanonicalRealCSC();
  g_res_acc.clear();
  g_nr_mos = NrMosState();
  g_nr_semi = NrSemiState();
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

int slu_nr_semi_setup(
    int, int, int, int, int,
    const int*, const double*,
    const int*, const double*,
    const int*, const double*,
    const int*) {
  return -1;
}

int slu_nr_semi_set_state(
    const double*, const double*, const double*,
    const double*, const double*, const double*) {
  return -1;
}

int slu_nr_semi_get_cap_state(double*, double*, double*) {
  return -1;
}

int slu_nr_semi_commit_state(
    double, double, double, double,
    double*, double*, double*, double*) {
  return -1;
}

int slu_nr_semi_solve_step(
    const double*, const double*, const double*,
    const double*, double, int, int, double,
    double, double, double, double,
    double*, int*) {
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
