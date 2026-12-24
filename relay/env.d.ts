// The bindings that `cloudflare:workers` gives to the tests.
declare namespace Cloudflare {
  interface Env extends import("./src/session").Env {}
  interface GlobalProps {
    mainModule: typeof import("./src/index");
    durableNamespaces: "Session";
  }
}

// The browser types that `src/shared` needs hide this addition of the Workers runtime.
interface SubtleCrypto {
  timingSafeEqual(a: ArrayBufferView, b: ArrayBufferView): boolean;
}
