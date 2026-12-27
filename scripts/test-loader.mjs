export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('@deepseek-ai/')) return { url: 'test-mock:' + specifier, shortCircuit: true };
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (!url.startsWith('test-mock:')) return nextLoad(url, context);
  const spec = url.slice('test-mock:'.length);
  let source;
  if (spec === '@deepseek-ai/dsh-brand') {
    source = 'export const brandString = (s) => s; export default { brandString };';
  } else if (spec === '@deepseek-ai/dsh-llm') {
    source = "export const createUserMessage = ({ content, source }) => ({ id: 'm-1', role: 'user', content, source }); export default { createUserMessage };";
  } else if (spec === '@deepseek-ai/schemastery') {
    source = `
      const wrap = (defaultVal) => {
        const fn = (v) => (v === undefined || v === null ? defaultVal : v);
        fn.default = (d) => wrap(d);
        fn.volatile = () => fn;
        fn.min = () => fn;
        fn.max = () => fn;
        fn.required = () => fn;
        return fn;
      };
      const z = {
        string: () => wrap(''),
        number: () => wrap(0),
        boolean: () => wrap(false),
        array: () => wrap([]),
        dict: () => wrap({}),
        object: (shape) => wrap(Object.fromEntries(Object.entries(shape).map(([k, s]) => [k, s(undefined)]))),
        union: (opts) => wrap(opts[0]),
      };
      export default z;
    `;
  } else if (spec === '@deepseek-ai/dsh-subagent') {
    source = `
      import { isAbsolute } from 'node:path';
      export const NO_START_CAPABILITIES = Object.freeze({ agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false });
      export function assertUsableCwd(prefix, label, cwd) {
        if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new Error(prefix + ': invalid cwd ' + cwd);
        return cwd;
      }
      export function subprocessRunHandle(parts) {
        let disposal;
        return {
          id: parts.id, result: parts.result,
          dispose() {
            if (disposal !== undefined) return disposal;
            parts.signal.removeEventListener('abort', parts.onAbort);
            parts.requestCancel();
            disposal = parts.teardown();
            return disposal;
          },
        };
      }
      export async function settleRunResult(parts) {
        try {
          const r = await parts.attempt();
          if (parts.cancelled()) return { output: parts.collectOutput(), stopReason: 'aborted' };
          return r;
        } catch (err) {
          if (parts.cancelled()) return { output: parts.collectOutput(), stopReason: 'aborted' };
          const diag = parts.collectDiagnostic?.();
          return { output: parts.collectOutput(), ...(diag ? { diagnostic: diag } : {}), stopReason: 'error' };
        } finally {
          parts.signal.removeEventListener('abort', parts.onAbort);
        }
      }
    `;
  } else {
    source = 'export default {};';
  }
  return { format: 'module', source, shortCircuit: true };
}
