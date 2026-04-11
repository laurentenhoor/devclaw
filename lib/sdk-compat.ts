import * as pluginSdk from "openclaw/plugin-sdk";

type JsonResultFn = (...args: any[]) => any;

let coreJsonResult: JsonResultFn | undefined;
try {
  const coreModule = await import("openclaw/plugin-sdk/core");
  if (typeof coreModule.jsonResult === "function") {
    coreJsonResult = coreModule.jsonResult as JsonResultFn;
  }
} catch {
  // Older OpenClaw builds may not expose the core entrypoint.
}

const rootJsonResult =
  typeof (pluginSdk as { jsonResult?: unknown }).jsonResult === "function"
    ? ((pluginSdk as { jsonResult: JsonResultFn }).jsonResult)
    : undefined;

export const jsonResult: JsonResultFn = ((...args: any[]) => {
  const fn = rootJsonResult ?? coreJsonResult;
  if (!fn) {
    throw new Error(
      "DevClaw could not resolve jsonResult from openclaw/plugin-sdk or openclaw/plugin-sdk/core"
    );
  }
  return fn(...args);
}) as JsonResultFn;
