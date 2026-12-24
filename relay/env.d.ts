// The bindings that `cloudflare:workers` gives to the tests.
type RelayEnv = import("./src/session").Env;

declare namespace Cloudflare {
  interface Env extends RelayEnv {}
  interface GlobalProps {
    mainModule: typeof import("./src/index");
    durableNamespaces: "Session";
  }
}

// The browser types that `src/shared` needs hide this addition of the Workers runtime.
interface SubtleCrypto {
  timingSafeEqual(a: ArrayBufferView, b: ArrayBufferView): boolean;
}
