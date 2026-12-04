import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * curl_compare.py --only-ops / --exclude-ops (#843). run-oca.sh replays the
 * negative suite with curl in its normal loop while the cluster processes,
 * and again for the end-of-run operations while it is in RECOVERING mode;
 * each replay must cover only its own operations, or the restore checks would
 * be replayed in the wrong mode and report false mismatches.
 */

const SCRIPTS_DIR = join(import.meta.dirname, '..', '..', 'scripts', 'e2e');

function runPython(code: string): unknown {
  const res = spawnSync('python3', ['-I', '-c', code, SCRIPTS_DIR], { encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`python failed: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

describe('curl oracle: operation filter', () => {
  it('parses a comma list, ignoring blanks and spaces', () => {
    expect(
      runPython(
        [
          'import json, sys',
          'sys.path.insert(0, sys.argv[1])',
          'import curl_compare as cc',
          'print(json.dumps(sorted(cc.parse_ops(" restore, changeClusterMode,,"))))',
        ].join('\n'),
      ),
    ).toEqual(['changeClusterMode', 'restore']);
  });

  it('selects by --only-ops, then drops --exclude-ops', () => {
    expect(
      runPython(
        [
          'import json, sys',
          'sys.path.insert(0, sys.argv[1])',
          'import curl_compare as cc',
          'only, excl, none = {"restore"}, {"restore"}, set()',
          'print(json.dumps([',
          '  cc.op_selected("restore", only, none),',
          '  cc.op_selected("getUser", only, none),',
          '  cc.op_selected("restore", none, excl),',
          '  cc.op_selected("getUser", none, excl),',
          '  cc.op_selected("getUser", none, none),',
          ']))',
        ].join('\n'),
      ),
    ).toEqual([true, false, false, true, true]);
  });
});
