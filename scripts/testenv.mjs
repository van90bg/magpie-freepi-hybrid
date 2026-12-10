// Hermetic state directory: the session store must never touch the real home
// directory while tests run. Imported first by every test file that creates a relay.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.MAGPIE_FREEPI_DIR = mkdtempSync(join(tmpdir(), "freepi-test-"));
