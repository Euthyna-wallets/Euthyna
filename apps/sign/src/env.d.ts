/// <reference types="vite/client" />
interface ImportMetaEnv {
  /** A second console allowed to open this window, for a local build only (never in production). */
  readonly VITE_EXTRA_OPENER?: string;
}
