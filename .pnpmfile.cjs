// SPDX-License-Identifier: AGPL-3.0-only

// typescript-eslint 8.x supports TypeScript < 6.1 only, while the workspace compiler (typecheck) is
// TypeScript 7. Give every package of the typescript-eslint family its own TypeScript 5.9 instead of
// the workspace one, so type-aware linting runs on 5.9 and `tsc` stays on 7.
const LINT_TYPESCRIPT = 'npm:typescript@~5.9.3';
const NEEDS_LINT_TYPESCRIPT = /^(typescript-eslint|@typescript-eslint\/.+|ts-api-utils)$/;

function readPackage(pkg) {
  if (NEEDS_LINT_TYPESCRIPT.test(pkg.name) && pkg.peerDependencies?.typescript) {
    delete pkg.peerDependencies.typescript;
    if (pkg.peerDependenciesMeta) delete pkg.peerDependenciesMeta.typescript;
    pkg.dependencies = { ...pkg.dependencies, typescript: LINT_TYPESCRIPT };
  }
  return pkg;
}

module.exports = { hooks: { readPackage } };
