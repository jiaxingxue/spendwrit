/**
 * Worker (workerd) path: wrangler imports the .wasm as a precompiled WebAssembly.Module, and
 * `initSync({ module })` instantiates it once at module scope, and one warm-up evaluation runs
 * there too, so no request pays for instantiation or the first-call compilation.
 * Server side only; never bundle this for the browser.
 */
import * as cedar from "@cedar-policy/cedar-wasm/web";
import cedarModule from "@cedar-policy/cedar-wasm/web/cedar_wasm_bg.wasm";
import { createWasmAuthorizer } from "./wasm-core.js";

cedar.initSync({ module: cedarModule });

export const cedarWasmAuthorizer = createWasmAuthorizer(cedar, { warmUp: true });
