// Sparse LU solver exported to WASM (Eigen SparseLU backend).
// ABI: see docs/wasm-solver-design.md. No exceptions cross the boundary.
//
// Both real (DC/TRAN Newton iterations) and complex (AC frequency sweeps)
// re-factorize the same CSC pattern repeatedly. The plain ABIs
// (slu_factorize / slu_factorize_c) redo analyzePattern every call; the
// *symbolic-reuse* ABIs split that into analyze (once) + numeric factor:
//   slu_analyze_r(n, nnz, indptr, indices, data)    -> 0 ok / 2 bad args / 3 symbolic failed / 4 pattern mismatch
//   slu_factor_r(data)                              -> 0 ok / 1 numeric failed / 2 no pattern / 5 structure changed
//   slu_pattern_n_r() / slu_pattern_nnz_r()         -> sizes of the cached real pattern (0 = none)
//   slu_analyze_c(n, nnz, indptr, indices, re, im)  -> 0 ok / 2 bad args / 3 symbolic failed / 4 pattern mismatch
//   slu_factor_c(re, im)                            -> 0 ok / 1 numeric failed / 2 no pattern / 5 structure changed
//   slu_pattern_n_c() / slu_pattern_nnz_c()         -> sizes of the cached complex pattern (0 = none)
// Pattern identity: the caller keeps the exact same CSC arrays (same positions,
// in the same order) and only changes values. Explicit zeros at analyze time
// are *not* stored by Eigen, so analyze records a caller-position -> Eigen-value
// map; numeric factor updates only mapped values and returns 5 if a
// previously-zero position becomes non-zero (caller falls back to re-analyze).
#include <Eigen/Sparse>
#include <Eigen/SparseLU>
#include <complex>
#include <cstdint>
#include <cstring>
#include <memory>
#include <unordered_map>
#include <vector>

using SpMat = Eigen::SparseMatrix<double>;
using Solver = Eigen::SparseLU<SpMat, Eigen::COLAMDOrdering<int>>;

using CSpMat = Eigen::SparseMatrix<std::complex<double>>;
using CSolver = Eigen::SparseLU<CSpMat, Eigen::COLAMDOrdering<int>>;

static SpMat g_A;
static std::unique_ptr<Solver> g_lu;
static int g_n = 0;
static int g_status = 0;
static int g_nnz_r = 0;
/** caller CSC position -> g_A value index (-1 = zero at analyze time) */
static std::vector<int> g_pos_r;

static CSpMat g_Ac;
static std::unique_ptr<CSolver> g_luc;
static int g_nc = 0;
static int g_statusc = 0;
static int g_nnz_c = 0;
/** caller CSC position -> g_Ac value index (-1 = zero at analyze time) */
static std::vector<int> g_pos;

extern "C" {

int slu_factorize(int n, int nnz, const int* indptr, const int* indices, const double* data) {
  if (n <= 0 || nnz < 0 || !indptr || !indices || !data) return 2;
  g_n = n;
  g_status = 2;
  g_nnz_r = 0;
  g_pos_r.clear();
  std::vector<Eigen::Triplet<double>> trips;
  trips.reserve(static_cast<size_t>(nnz));
  for (int j = 0; j < n; ++j) {
    for (int k = indptr[j]; k < indptr[j + 1]; ++k) {
      if (data[k] != 0.0) trips.emplace_back(indices[k], j, data[k]);
    }
  }
  g_A.resize(n, n);
  g_A.setFromTriplets(trips.begin(), trips.end());
  g_lu = std::make_unique<Solver>();
  g_lu->analyzePattern(g_A);
  g_lu->factorize(g_A);
  if (g_lu->info() != Eigen::Success) { g_status = 1; return g_status; }
  g_status = 0;
  return 0;
}

// ---- real symbolic-reuse ABI (DC/TRAN Newton iterations: analyzePattern once, numeric per iter) ----

int slu_analyze_r(int n, int nnz, const int* indptr, const int* indices, const double* data) {
  if (n <= 0 || nnz <= 0 || !indptr || !indices || !data) return 2;
  g_n = n;
  g_nnz_r = 0;
  g_status = 2;
  g_pos_r.assign(static_cast<size_t>(nnz), -1);
  std::vector<Eigen::Triplet<double>> trips;
  trips.reserve(static_cast<size_t>(nnz));
  size_t nonZeroCount = 0;
  for (int j = 0; j < n; ++j) {
    for (int k = indptr[j]; k < indptr[j + 1]; ++k) {
      const double v = data[k];
      if (v == 0.0) continue;
      trips.emplace_back(indices[k], j, v);
      ++nonZeroCount;
    }
  }
  if (trips.empty()) return 4;
  g_A.resize(n, n);
  g_A.setFromTriplets(trips.begin(), trips.end());
  if (static_cast<int>(g_A.nonZeros()) != static_cast<int>(trips.size())) {
    g_A = SpMat();
    g_pos_r.clear();
    return 4;
  }
  std::unordered_map<uint64_t, int> indexByKey;
  indexByKey.reserve(static_cast<size_t>(g_A.nonZeros()) * 2);
  for (int j = 0; j < n; ++j) {
    const int base = static_cast<int>(g_A.outerIndexPtr()[j]);
    int offset = 0;
    for (SpMat::InnerIterator it(g_A, j); it; ++it, ++offset) {
      const uint64_t key = (static_cast<uint64_t>(j) << 32) | static_cast<uint32_t>(it.row());
      indexByKey.emplace(key, base + offset);
    }
  }
  size_t t = 0;
  for (int j = 0; j < n; ++j) {
    for (int k = indptr[j]; k < indptr[j + 1]; ++k) {
      if (data[k] == 0.0) continue;
      const uint64_t key = (static_cast<uint64_t>(j) << 32) | static_cast<uint32_t>(indices[k]);
      const auto found = indexByKey.find(key);
      if (found == indexByKey.end()) return 4;
      g_pos_r[static_cast<size_t>(k)] = found->second;
      ++t;
    }
  }
  if (t != nonZeroCount) return 4;
  g_lu = std::make_unique<Solver>();
  g_lu->analyzePattern(g_A);
  g_lu->factorize(g_A);
  if (g_lu->info() != Eigen::Success) {
    g_lu.reset();
    g_pos_r.clear();
    g_status = 3;
    return 3;
  }
  g_nnz_r = nnz;
  g_status = 0;
  return 0;
}

int slu_factor_r(const double* data) {
  if (!data || g_nnz_r <= 0 || !g_lu) return 2;
  if (static_cast<int>(g_pos_r.size()) != g_nnz_r) return 5;
  double* values = g_A.valuePtr();
  if (!values) return 5;
  for (int k = 0; k < g_nnz_r; ++k) {
    const int pos = g_pos_r[static_cast<size_t>(k)];
    if (pos < 0) {
      if (data[k] != 0.0) { g_status = 5; return 5; }
      continue;
    }
    values[pos] = data[k];
  }
  g_lu->factorize(g_A);
  if (g_lu->info() != Eigen::Success) { g_status = 1; return 1; }
  g_status = 0;
  return 0;
}

int slu_pattern_n_r() { return g_nnz_r > 0 ? g_n : 0; }
int slu_pattern_nnz_r() { return g_nnz_r; }

int slu_solve(const double* b, double* x) {
  if (!b || !x || g_n <= 0 || !g_lu) return 2;
  Eigen::Map<const Eigen::VectorXd> bv(b, g_n);
  Eigen::Map<Eigen::VectorXd> xv(x, g_n);
  xv = g_lu->solve(bv);
  if (g_lu->info() != Eigen::Success) { g_status = 1; return g_status; }
  g_status = 0;
  return 0;
}

void slu_dispose() {
  g_lu.reset();
  g_A = SpMat();
  g_n = 0;
  g_nnz_r = 0;
  g_pos_r.clear();
  g_status = 0;
}

int slu_last_error() { return g_status; }

int slu_factorize_c(int n, int nnz, const int* indptr, const int* indices,
                    const double* data_re, const double* data_im) {
  if (n <= 0 || nnz < 0 || !indptr || !indices || !data_re || !data_im) return 2;
  g_nc = n;
  g_statusc = 2;
  g_nnz_c = 0;
  g_pos.clear();
  std::vector<Eigen::Triplet<std::complex<double>>> trips;
  trips.reserve(static_cast<size_t>(nnz));
  for (int j = 0; j < n; ++j) {
    for (int k = indptr[j]; k < indptr[j + 1]; ++k) {
      if (data_re[k] != 0.0 || data_im[k] != 0.0) {
        trips.emplace_back(indices[k], j, std::complex<double>(data_re[k], data_im[k]));
      }
    }
  }
  g_Ac.resize(n, n);
  g_Ac.setFromTriplets(trips.begin(), trips.end());
  g_luc = std::make_unique<CSolver>();
  g_luc->analyzePattern(g_Ac);
  g_luc->factorize(g_Ac);
  if (g_luc->info() != Eigen::Success) { g_statusc = 1; return g_statusc; }
  g_statusc = 0;
  return 0;
}

// ---- complex symbolic-reuse ABI (AC sweep: analyzePattern once, numeric per frequency) ----

int slu_analyze_c(int n, int nnz, const int* indptr, const int* indices,
                  const double* data_re, const double* data_im) {
  if (n <= 0 || nnz <= 0 || !indptr || !indices || !data_re || !data_im) return 2;
  g_nc = n;
  g_nnz_c = 0;
  g_statusc = 2;
  g_pos.assign(static_cast<size_t>(nnz), -1);
  std::vector<Eigen::Triplet<std::complex<double>>> trips;
  trips.reserve(static_cast<size_t>(nnz));
  std::vector<uint64_t> keys; // caller positions that are structurally stored, in insertion order
  keys.reserve(static_cast<size_t>(nnz));
  for (int j = 0; j < n; ++j) {
    for (int k = indptr[j]; k < indptr[j + 1]; ++k) {
      const double re = data_re[k];
      const double im = data_im[k];
      if (re == 0.0 && im == 0.0) continue; // Eigen would drop it anyway
      trips.emplace_back(indices[k], j, std::complex<double>(re, im));
      keys.push_back((static_cast<uint64_t>(j) << 32) | static_cast<uint32_t>(indices[k]));
    }
  }
  if (trips.empty()) return 4;
  g_Ac.resize(n, n);
  g_Ac.setFromTriplets(trips.begin(), trips.end());
  if (static_cast<int>(g_Ac.nonZeros()) != static_cast<int>(trips.size())) {
    // duplicate (row,col) entries collapsed: pattern cannot be mapped 1:1
    g_Ac = CSpMat();
    return 4;
  }
  // Record caller position -> Eigen value index (columns are iterated in order,
  // inner indices are sorted by Eigen after setFromTriplets).
  std::unordered_map<uint64_t, int> indexByKey;
  indexByKey.reserve(static_cast<size_t>(g_Ac.nonZeros()) * 2);
  for (int j = 0; j < n; ++j) {
    // Compressed column-major: value index = outerIndexPtr()[j] + offset in column.
    // Eigen's InnerIterator::index() is the inner (row) index, not the global one.
    const int base = static_cast<int>(g_Ac.outerIndexPtr()[j]);
    int offset = 0;
    for (CSpMat::InnerIterator it(g_Ac, j); it; ++it, ++offset) {
      const uint64_t key = (static_cast<uint64_t>(j) << 32) | static_cast<uint32_t>(it.row());
      indexByKey.emplace(key, base + offset);
    }
  }
  // Second pass over the caller CSC to fill g_pos (keys vector is aligned with
  // the trip order; the map lookup above is keyed by (col,row)).
  size_t t = 0;
  for (int j = 0; j < n; ++j) {
    for (int k = indptr[j]; k < indptr[j + 1]; ++k) {
      if (data_re[k] == 0.0 && data_im[k] == 0.0) continue;
      const uint64_t key = (static_cast<uint64_t>(j) << 32) | static_cast<uint32_t>(indices[k]);
      const auto found = indexByKey.find(key);
      if (found == indexByKey.end()) return 4;
      g_pos[static_cast<size_t>(k)] = found->second;
      ++t;
    }
  }
  if (t != keys.size()) return 4;
  g_luc = std::make_unique<CSolver>();
  g_luc->analyzePattern(g_Ac);
  // Eigen's info() asserts m_isInitialized, which is only set by factorize();
  // perform the first numeric factorization here (values = first frequency) so
  // the object is initialized and symbolic success can be checked safely.
  g_luc->factorize(g_Ac);
  if (g_luc->info() != Eigen::Success) {
    g_luc.reset();
    g_pos.clear();
    g_statusc = 3;
    return 3;
  }
  g_nnz_c = nnz;
  g_statusc = 0;
  return 0;
}

int slu_factor_c(const double* data_re, const double* data_im) {
  if (!data_re || !data_im || g_nnz_c <= 0 || !g_luc) return 2;
  if (static_cast<int>(g_pos.size()) != g_nnz_c) return 5;
  // Numeric-only factorization: write mapped values in place, keep the symbolic phase.
  std::complex<double>* values = g_Ac.valuePtr();
  if (!values) return 5;
  for (int k = 0; k < g_nnz_c; ++k) {
    const int pos = g_pos[static_cast<size_t>(k)];
    if (pos < 0) {
      // This position was zero at analyze time and is still not part of the
      // stored pattern; a later non-zero value would change the structure.
      if (data_re[k] != 0.0 || data_im[k] != 0.0) { g_statusc = 5; return 5; }
      continue;
    }
    values[pos] = std::complex<double>(data_re[k], data_im[k]);
  }
  g_luc->factorize(g_Ac);
  if (g_luc->info() != Eigen::Success) { g_statusc = 1; return 1; }
  g_statusc = 0;
  return 0;
}

int slu_pattern_n_c() { return g_nnz_c > 0 ? g_nc : 0; }
int slu_pattern_nnz_c() { return g_nnz_c; }

int slu_solve_c(const double* b_re, const double* b_im, double* x_re, double* x_im) {
  if (!b_re || !b_im || !x_re || !x_im || g_nc <= 0 || !g_luc) return 2;
  Eigen::Map<const Eigen::VectorXd> br(b_re, g_nc);
  Eigen::Map<const Eigen::VectorXd> bi(b_im, g_nc);
  Eigen::VectorXcd b(g_nc);
  for (int i = 0; i < g_nc; ++i) b[i] = std::complex<double>(br[i], bi[i]);
  Eigen::VectorXcd x = g_luc->solve(b);
  if (g_luc->info() != Eigen::Success) { g_statusc = 1; return g_statusc; }
  for (int i = 0; i < g_nc; ++i) { x_re[i] = x[i].real(); x_im[i] = x[i].imag(); }
  g_statusc = 0;
  return 0;
}

void slu_dispose_c() {
  g_luc.reset();
  g_Ac = CSpMat();
  g_nc = 0;
  g_nnz_c = 0;
  g_pos.clear();
  g_statusc = 0;
}

int slu_last_error_c() { return g_statusc; }
}
