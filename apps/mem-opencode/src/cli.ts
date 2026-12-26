#!/usr/bin/env node
import { handleLoadError } from "./cli-error.js";

await import("./main.js").catch(error => handleLoadError(error, true));
