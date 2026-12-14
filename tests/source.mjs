// Execute a project's TS entry point with per-test doubles. Neither global fetch,
// timers nor require.cache are patched. Unmocked local services fail closed.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';
import ts from 'typescript';

export function source(path, mocks = {}, globals = {}) {
    const filename = fileURLToPath(new URL('../' + path, import.meta.url));
    const nativeRequire = createRequire(filename);
    const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
        fileName: filename,
        compilerOptions: {
            target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
            esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX,
        }
    });
    const bindings = {
        require(id) {
            if (Object.hasOwn(mocks, id)) return mocks[id];
            if (id.startsWith('.') || id.startsWith('@/')) throw new Error('Missing test dependency: ' + id);
            return nativeRequire(id);
        },
        exports: {},
        process: { env: { NODE_ENV: 'test' } },
        fetch: async () => { throw new Error('Unexpected network request'); },
        ...globals,
    };
    compileFunction(outputText, Object.keys(bindings), { filename })(...Object.values(bindings));
    return bindings.exports;
}

export const service = (name, ...rest) => source('backend/src/services/' + name + '.service.ts', ...rest);
