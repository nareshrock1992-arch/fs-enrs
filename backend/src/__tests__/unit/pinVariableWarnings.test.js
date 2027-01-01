// SEC-ENS-GATHER-PIN: publish warnings for a flow that relies on a secret PIN variable, and keypad digits never sent to browsers.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { pinVariableWarnings } from '../../utils/ivrGraphValidator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const base = {
  g: { type: 'gather', variable_name: 'Caller_PIN', branches: { _default: 'c' } },
  c: { type: 'condition', variable: 'caller_pin', operator: 'ens_pin_valid', true_node: 'e', false_node: 'h' },
  e: { type: 'ens', ens_config_var: 'ens_configuration_id', next: 'h' },
  h: { type: 'hangup' },
};

describe('pinVariableWarnings', () => {
  it('a clean PIN flow: no warning', () => {
    expect(pinVariableWarnings(base)).toEqual([]);
  });
  it('a ${caller_pin} reference (any case) in another step: one warning naming the node', () => {
    const w = pinVariableWarnings({ ...base, s: { type: 'say', text: 'You typed ${CALLER_PIN}', next: 'h' } });
    expect(w).toHaveLength(1);
    expect(w[0]).toMatch(/^Node "s": \$\{caller_pin\} holds an ENS PIN/);
  });
  it('a Play step using the PIN variable as its file: one warning', () => {
    const w = pinVariableWarnings({ ...base, p: { type: 'play', audio_source_type: 'variable', audio_variable: 'CALLER_pin', next: 'h' } });
    expect(w).toEqual([expect.stringMatching(/^Node "p": plays the file named in "caller_pin"/)]);
  });
  it('a second step writing the PIN variable: one warning listing the writers', () => {
    const w = pinVariableWarnings({ ...base, m: { type: 'gather', variable_name: 'caller_pin', branches: {} } });
    expect(w).toHaveLength(1);
    expect(w[0]).toContain('also written by 1 other step(s) (g, m)');
  });
  it('a PIN check on a variable no step writes (e.g. caller_id_number): no warning', () => {
    const nodes = { c: { ...base.c, variable: 'caller_id_number' }, s: { type: 'say', text: '${caller_id_number}' } };
    expect(pinVariableWarnings(nodes)).toEqual([]);
  });
  it('flows without an ENS PIN check: no warning', () => {
    expect(pinVariableWarnings({ g: base.g, s: { type: 'say', text: '${Caller_PIN}' } })).toEqual([]);
  });
});

describe('keypad digits never reach browsers', () => {
  it('eslService does not emit channel.dtmf to sockets', () => {
    const src = readFileSync(path.resolve(__dirname, '../../services/eslService.js'), 'utf8');
    expect(src).not.toMatch(/emit\(\s*['"]channel\.dtmf['"]/);
  });
});
