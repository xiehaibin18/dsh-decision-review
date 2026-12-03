// Browser-only type declarations for upstream `@deepseek-ai/cordis-plugin-loader`
// (transitively imported by `@deepseek-ai/dsh-client-modules/client`). Kept narrow
// so `tsconfig.client.json` does not expose full `@types/node` globals to client code.
declare namespace NodeJS {
  type Signals = string
}

declare module 'node:module' {
  export interface LoadHookContext {
    format?: string | null
    importAttributes?: ImportAttributes
  }
}
