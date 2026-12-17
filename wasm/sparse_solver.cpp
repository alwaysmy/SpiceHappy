// Sparse LU solver exported to WASM.
// Default build with -DSPICEHAPPY_USE_KLU uses SuiteSparse KLU 2.3.6 (BTF + AMD/COLAMD +
// Gilbert-Peierls left-looking LU + in-place klu_refactor), the industry-standard SPICE
// circuit matrix solver. Compiling without -DSPICEHAPPY_USE_KLU falls back to Eigen SparseLU.
//
// ABI: see docs/wasm-solver-design.md. No exceptions cross the boundary.
//   slu_factorize(n, nnz, indptr, indices, data)    -> 0 ok / 1 singular / 2 bad args
//   slu_analyze_r(n, nnz, indptr, indices, data)    -> 0 ok / 1 singular / 2 bad args / 3 symbolic failed / 4 pattern mismatch
//   slu_factor_r(data)                              -> 0 ok / 1 numeric failed / 2 no pattern / 5 structure changed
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
};

static bool build_canonical_real(int n, int nnz, const int* indptr, const int* indices,
                                 const double* data, CanonicalRealCSC& out, bool build_map) {
  out.n = n;
  out.Ap.assign(static_cast<size_t>(n + 1), 0);
  out.Ai.clear();
  out.Ax.clear();
  out.had_duplicates = false;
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

static CanonicalComplexCSC g_kc;
static klu_common g_common_c;
static klu_symbolic* g_sym_c = nullptr;
static klu_numeric* g_num_c = nullptr;
static int g_nc = 0;
static int g_statusc = 0;
static int g_nnz_c = 0;

static void free_klu_real() {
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

extern "C" {

int slu_factorize(int n, int nnz, const int* indptr, const int* indices, const double* data) {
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

void slu_dispose() {
  free_klu_real();
  g_kr = CanonicalRealCSC();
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
