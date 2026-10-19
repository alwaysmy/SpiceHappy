// Sparse LU solver exported to WASM (Eigen SparseLU backend).
// ABI: see docs/wasm-solver-design.md. No exceptions cross the boundary.
#include <Eigen/Sparse>
#include <Eigen/SparseLU>
#include <cstring>

using SpMat = Eigen::SparseMatrix<double>;
using Solver = Eigen::SparseLU<SpMat, Eigen::COLAMDOrdering<int>>;

static SpMat g_A;
static Solver g_lu;
static int g_n = 0;
static int g_status = 0;

extern "C" {

int slu_factorize(int n, int nnz, const int* indptr, const int* indices, const double* data) {
  if (n <= 0 || nnz < 0 || !indptr || !indices || !data) return 2;
  g_n = n;
  g_status = 2;
  g_A.resize(n, n);
  g_A.reserve(nnz);
  g_A.makeCompressed();
  std::memcpy(g_A.outerIndexPtr(), indptr, (n + 1) * sizeof(int));
  if (nnz > 0) {
    std::memcpy(g_A.innerIndexPtr(), indices, nnz * sizeof(int));
    std::memcpy(g_A.valuePtr(), data, nnz * sizeof(double));
  }
  g_lu.analyzePattern(g_A);
  if (g_lu.info() != Eigen::Success) { g_status = 1; return g_status; }
  g_lu.factorize(g_A);
  if (g_lu.info() != Eigen::Success) { g_status = 1; return g_status; }
  g_status = 0;
  return 0;
}

int slu_solve(const double* b, double* x) {
  if (!b || !x || g_n <= 0) return 2;
  Eigen::Map<const Eigen::VectorXd> bv(b, g_n);
  Eigen::Map<Eigen::VectorXd> xv(x, g_n);
  xv = g_lu.solve(bv);
  if (g_lu.info() != Eigen::Success) { g_status = 1; return g_status; }
  g_status = 0;
  return 0;
}

void slu_dispose() {
  g_lu = Solver();
  g_A = SpMat();
  g_n = 0;
  g_status = 0;
}

int slu_last_error() { return g_status; }
}
