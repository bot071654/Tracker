/// <reference types="vite/client" />

interface ImportMetaEnv {
  /**
   * Base URL of the Hold'em Tracker API (see backend/app/main.py). Never a
   * database URL or credential - the extension only ever knows this one
   * HTTPS (or, for local dev, HTTP-to-localhost) base address.
   *
   * Set via extension/.env.local (gitignored) or the environment when
   * running `npm run build`. See extension/.env.example.
   */
  readonly VITE_API_BASE_URL?: string;
  /**
   * "local" makes EVERY tracker session use an in-memory recorder instead of
   * the API (background/apiClients.ts). Set only by `npm run
   * build:practice-local` (extension/.env.practicelocal); anything else, or
   * unset, leaves the normal production behaviour untouched.
   */
  readonly VITE_API_MODE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
