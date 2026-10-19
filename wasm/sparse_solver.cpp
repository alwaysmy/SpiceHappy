// Sparse LU solver exported to WASM (Eigen SparseLU backend).
// ABI: see docs/wasm-solver-design.md. No exceptions cross the boundary.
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
  g_statusc = 0;
}

int slu_last_error_c() { return g_statusc; }
}
