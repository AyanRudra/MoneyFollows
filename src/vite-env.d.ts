/// <reference types="vite/client" />
interface ImportMetaEnv {
  readonly VITE_SUPABASE_URL?: string;
  readonly VITE_SUPABASE_KEY?: string;
}
/** ISO time of the production build, set by `define` in vite.config.ts. */
declare const __BUILD_TIME__: string | undefined;
