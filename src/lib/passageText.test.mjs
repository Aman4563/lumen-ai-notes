import assert from "node:assert/strict";
import test from "node:test";

import { withoutBlankEdges } from "./passageText.js";

test("only blank lines go: the first line keeps its own spaces", () => {
  assert.equal(withoutBlankEdges("\n  \n    return self.net(x)\n\ndone  \n\n"), "    return self.net(x)\n\ndone");
  assert.equal(withoutBlankEdges("\r\n\r\n\tx = 1\r\ny = 2\r\n"), "\tx = 1\ny = 2");
  assert.equal(withoutBlankEdges("no edges"), "no edges");
  for (const blank of ["", "   ", "\n \n\t", null, undefined]) assert.equal(withoutBlankEdges(blank), "");
});
