// business_hours ("Check opening hours", M4c) — registry contract + validation.
// Zero DB: validateGraph on a graph with business_hours + transfer/hangup nodes only.
import { describe, it, expect } from 'vitest';
import { getNodeType, publicNodeTypes } from '../../nodeTypes/registry.js';
import { AnyNodeSchema, AnyNodeSchemaDraft, DraftGraphSchema } from '../../validators/ivrValidator.js';
import { validateNode } from '../../validators/nodeSchemaFromRegistry.js';
import { validateGraph } from '../../utils/ivrGraphValidator.js';
import { generateIvrExecutorLua } from '../../utils/luaGenerator.js';

describe('registry entry (build contract item 4)', () => {
  const n = getNodeType('business_hours');

  it('has the contract type, label, category, ports and exit labels', () => {
    expect(n).toBeTruthy();
    expect(n.label).toBe('Check opening hours');
    expect(n.category).toBe('Logic');
    expect(n.ports).toBe('branches');
    expect(n.portLabels).toEqual({ open: 'Open', closed: 'Closed', holiday: 'Holiday', cant_check: "Can't check" });
    expect(n.branchKeys).toEqual(['open', 'closed', 'holiday', 'cant_check']);
    expect(n.apiEndpoint).toBeNull();
  });

  it('fields: schedule_id (schedule_ref, required) and branches (branches_map)', () => {
    const f = Object.fromEntries(n.configSchema.map(x => [x.key, x]));
    expect(f.schedule_id.fieldType).toBe('schedule_ref');
    expect(f.schedule_id.required).toBe(true);
    expect(f.branches.fieldType).toBe('branches_map');
  });

  it('is exposed to the designer without its Lua', () => {
    const pub = publicNodeTypes().find(x => x.type === 'business_hours');
    expect(pub.portLabels.cant_check).toBe("Can't check");
    expect(pub).not.toHaveProperty('luaHandler');
  });

  it('Lua: library mode, schedules/<id>.hrs, INFO log, dispatched', () => {
    expect(n.luaHandler).toContain('CC_HOURS_AS_LIBRARY = true');
    expect(n.luaHandler).toContain('pcall(dofile, dir .. "/cc_hours.lua")');
    expect(n.luaHandler).toContain('"/schedules/" .. sid .. ".hrs"');
    expect(n.luaHandler).toContain('cc_hours_dirs(bh_global("cc_hours_dir"), bh_global("storage_dir"))');
    expect(n.luaHandler).toContain('cc_hours_decide(text, os.time())');
    expect(n.luaHandler).toContain('freeswitch.consoleLog("INFO", "[ivr_executor] business_hours');
    const lua = generateIvrExecutorLua({ apiBase: 'http://127.0.0.1:4100', apiKey: 'k' });
    expect(lua).toMatch(/\bbusiness_hours\s*=\s*exec_business_hours,/);
    // The old Condition time checks are untouched.
    expect(lua).toContain('elseif op == "time_of_day" then');
    expect(lua).toContain('elseif op == "day_of_week" then');
  });
});

describe('zod validation', () => {
  const node = (extra) => ({ type: 'business_hours', ...extra });

  it('draft: a freshly dropped step without a schedule saves', () => {
    expect(AnyNodeSchemaDraft.safeParse(node({})).success).toBe(true);
    expect(DraftGraphSchema.safeParse({ entry_node_id: 'b', nodes: { b: node({}) } }).success).toBe(true);
  });

  it('validate/publish: schedule is required', () => {
    const r = AnyNodeSchema.safeParse(node({ branches: { open: 'x' } }));
    expect(r.success).toBe(false);
    expect(r.error.issues.map(i => i.message).join(' ')).toContain('choose a schedule');
  });

  it('accepts a positive integer schedule and the four exits', () => {
    const r = AnyNodeSchema.safeParse(node({ schedule_id: 7, branches: { open: 'a', closed: 'b', holiday: 'c', cant_check: 'd' } }));
    expect(r.success).toBe(true);
  });

  for (const bad of [0, -1, 1.5, '7', 'abc', null]) {
    it(`rejects schedule_id ${JSON.stringify(bad)}`, () => {
      expect(AnyNodeSchema.safeParse(node({ schedule_id: bad, branches: { open: 'a' } })).success).toBe(false);
    });
  }

  it('rejects an unknown exit key and a bad target id', () => {
    expect(AnyNodeSchema.safeParse(node({ schedule_id: 7, branches: { opne: 'a' } })).success).toBe(false);
    expect(AnyNodeSchema.safeParse(node({ schedule_id: 7, branches: { open: 'bad id!' } })).success).toBe(false);
  });

  it('registry-derived schema treats schedule_ref as a positive integer id', () => {
    expect(validateNode(node({ schedule_id: 7, branches: {} })).ok).toBe(true);
    expect(validateNode(node({ schedule_id: '7', branches: {} })).ok).toBe(false);
  });
});

describe('graph validator', () => {
  const graph = (branches) => ({
    entry_node_id: 'b',
    nodes: { b: { type: 'business_hours', schedule_id: 7, branches }, o: { type: 'hangup' }, c: { type: 'hangup' } },
  });
  const bhWarnings = r => r.warnings.filter(w => w.includes('(Check opening hours)'));

  it('warns (does not block) when the Open exit is not connected', async () => {
    const r = await validateGraph(graph({ closed: 'c' }), 1);
    expect(r.valid).toBe(true);
    expect(bhWarnings(r)).toHaveLength(1);
    expect(bhWarnings(r)[0]).toContain('"Open" exit is not connected');
  });

  it('no warning when Open is connected (Holiday / Can\'t check optional)', async () => {
    const r = await validateGraph(graph({ open: 'o', closed: 'c' }), 1);
    expect(r.valid).toBe(true);
    expect(bhWarnings(r)).toHaveLength(0);
  });

  it('a step without a schedule fails validation (publish refuses it)', async () => {
    const g = graph({ open: 'o' });
    delete g.nodes.b.schedule_id;
    const r = await validateGraph(g, 1);
    expect(r.valid).toBe(false);
  });

  it('exit targets must exist', async () => {
    const r = await validateGraph(graph({ open: 'missing' }), 1);
    expect(r.valid).toBe(false);
  });
});
