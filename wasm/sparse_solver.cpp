// Sparse LU solver exported to WASM (Eigen SparseLU backend).
// ABI: see docs/wasm-solver-design.md. No exceptions cross the boundary.
//
// AC sweeps re-factorize the same CSC pattern once per frequency. The plain ABI
// (slu_factorize_c) redoes analyzePattern every call; the *symbolic-reuse* ABI
// below splits that into slu_analyze_c (once) + slu_factor_c (numeric only):
//   slu_analyze_c(n, nnz, indptr, indices, re, im)  -> 0 ok / 2 bad args / 3 symbolic failed / 4 pattern mismatch
//   slu_factor_c(re, im)                            -> 0 ok / 1 numeric failed / 2 no pattern
//   slu_pattern_n_c() / slu_pattern_nnz_c()         -> sizes of the cached pattern (0 = none)
// Pattern identity: the caller keeps the exact same CSC arrays (same values
// positions, in the same order) and only changes re/im. slu_analyze_c stores
// every CSC entry, including explicit zeros, so position k in the caller's CSC
// maps 1:1 to Eigen storage index k (no duplicates allowed in CSC).
#include <Eigen/Sparse>
#include <Eigen/SparseLU>
#include <complex>
#include <cstring>
#include <memory>
#include <vector>

using SpMat = Eigen::SparseMatrix<double>;
using Solver = Eigen::SparseLU<SpMat, Eigen::COLAMDOrdering<int>>;

using CSpMat = Eigen::SparseMatrix<std::complex<double>>;
using CSolver = Eigen::SparseLU<CSpMat, Eigen::COLAMDOrdering<int>>;

static SpMat g_A;
static std::unique_ptr<Solver> g_lu;
static int g_n = 0;
static int g_status = 0;

static CSpMat g_Ac;
static std::unique_ptr<CSolver> g_luc;
static int g_nc = 0;
static int g_statusc = 0;
static int g_nnz_c = 0;

extern "C" {

int slu_factorize(int n, int nnz, const int* indptr, const int* indices, const double* data) {
  if (n <= 0 || nnz < 0 || !indptr || !indices || !data) return 2;
  g_n = n;
  g_status = 2;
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
  g_status = 0;
}

int slu_last_error() { return g_status; }

int slu_factorize_c(int n, int nnz, const int* indptr, const int* indices,
                    const double* data_re, const double* data_im) {
  if (n <= 0 || nnz < 0 || !indptr || !indices || !data_re || !data_im) return 2;
  g_nc = n;
  g_statusc = 2;
  g_nnz_c = 0;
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

// ---- symbolic-reuse ABI (AC sweep: analyzePattern once, numeric per frequency) ----

int slu_analyze_c(int n, int nnz, const int* indptr, const int* indices,
                  const double* data_re, const double* data_im) {
  if (n <= 0 || nnz <= 0 || !indptr || !indices || !data_re || !data_im) return 2;
  g_nc = n;
  g_nnz_c = 0;
  g_statusc = 2;
  std::vector<Eigen::Triplet<std::complex<double>>> trips;
  trips.reserve(static_cast<size_t>(nnz));
  // Keep every CSC entry (including explicit zeros) so that storage index k
  // corresponds exactly to the caller's CSC position k.
  for (int j = 0; j < n; ++j) {
    for (int k = indptr[j]; k < indptr[j + 1]; ++k) {
      trips.emplace_back(indices[k], j, std::complex<double>(data_re[k], data_im[k]));
    }
  }
  g_Ac.resize(n, n);
  g_Ac.setFromTriplets(trips.begin(), trips.end());
  if (g_Ac.nonZeros() != nnz) {
    // duplicate (row,col) entries collapsed: pattern cannot be mapped 1:1
    g_Ac = CSpMat();
    return 4;
  }
  g_luc = std::make_unique<CSolver>();
  g_luc->analyzePattern(g_Ac);
  if (g_luc->info() != Eigen::Success) {
    g_luc.reset();
    g_statusc = 3;
    return 3;
  }
  g_nnz_c = nnz;
  g_statusc = 0;
  return 0;
}

int slu_factor_c(const double* data_re, const double* data_im) {
  if (!data_re || !data_im || g_nnz_c <= 0 || !g_luc) return 2;
  // Numeric-only factorization: write values in place, keep the symbolic phase.
  std::complex<double>* values = g_Ac.valuePtr();
  for (int k = 0; k < g_nnz_c; ++k) {
    values[k] = std::complex<double>(data_re[k], data_im[k]);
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
  g_statusc = 0;
}

int slu_last_error_c() { return g_statusc; }
}
