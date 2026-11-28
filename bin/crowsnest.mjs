#!/usr/bin/env node
import { installWarningFilter } from "../dist/cli/warnings.js";

installWarningFilter();
await import("../dist/cli/main.js");
