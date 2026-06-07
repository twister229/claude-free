#!/usr/bin/env node
import { main } from "../dist/cli.js";

main().catch((err) => {
  process.stderr.write(`${err?.stack ?? err}\n`);
  process.exit(1);
});
