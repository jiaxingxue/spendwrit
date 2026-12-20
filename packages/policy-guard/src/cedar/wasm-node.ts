/**
 * Node path (tests, bench): the same `web` build and `initSync({ module })` call the Worker uses,
 * with the WASM bytes compiled from disk. Initialised once at module scope.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as cedar from "@cedar-policy/cedar-wasm/web";
import { createWasmAuthorizer } from "./wasm-core.js";

const wasmPath = createRequire(import.meta.url).resolve("@cedar-policy/cedar-wasm/web/cedar_wasm_bg.wasm");
cedar.initSync({ module: new WebAssembly.Module(readFileSync(wasmPath)) });

export const cedarWasm = cedar;
export const cedarWasmAuthorizer = createWasmAuthorizer(cedar);
