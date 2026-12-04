/**
 * Resolve extension-style imports (`./guard`, `../llama-swap/engines`) the way
 * pi's loader does, so the extension sources run under plain Node.
 */
export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context);
  } catch (err) {
    if (specifier.startsWith(".") && !/\.[cm]?[jt]sx?$/.test(specifier)) {
      for (const candidate of [`${specifier}.ts`, `${specifier}/index.ts`, `${specifier}.js`]) {
        try {
          return await next(candidate, context);
        } catch {
          /* try the next candidate */
        }
      }
    }
    throw err;
  }
}
