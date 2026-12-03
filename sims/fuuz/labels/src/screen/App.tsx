/* Plant Sim Label Designs: ZPL label designs per factory and product on the platform's DocumentDesign (engine
 * zpl-handlebars), their mapping to a simulator's production signal, a live offline preview and the printed-label history.
 * Data: the labelsDesignApi flow only (api.ts). Merge and checks: labelCore.js (the same code the flows run). */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Alert from '@mui/material@5.18.0/Alert';
import Box from '@mui/material@5.18.0/Box';
import Button from '@mui/material@5.18.0/Button';
import Chip from '@mui/material@5.18.0/Chip';
import Divider from '@mui/material@5.18.0/Divider';
import FormControlLabel from '@mui/material@5.18.0/FormControlLabel';
import IconButton from '@mui/material@5.18.0/IconButton';
import List from '@mui/material@5.18.0/List';
import ListItemButton from '@mui/material@5.18.0/ListItemButton';
import ListItemText from '@mui/material@5.18.0/ListItemText';
import MenuItem from '@mui/material@5.18.0/MenuItem';
import Paper from '@mui/material@5.18.0/Paper';
import Snackbar from '@mui/material@5.18.0/Snackbar';
import Stack from '@mui/material@5.18.0/Stack';
import Switch from '@mui/material@5.18.0/Switch';
import Tab from '@mui/material@5.18.0/Tab';
import Tabs from '@mui/material@5.18.0/Tabs';
import TextField from '@mui/material@5.18.0/TextField';
import ToggleButton from '@mui/material@5.18.0/ToggleButton';
import ToggleButtonGroup from '@mui/material@5.18.0/ToggleButtonGroup';
import Tooltip from '@mui/material@5.18.0/Tooltip';
import Typography from '@mui/material@5.18.0/Typography';
import LABEL_CORE from './labelCore';
import LabelPreview from './LabelPreview';
import {
  getDesign, listDesigns, lookups, previewOnServer, printNow, saveDesign, seedFormats, setActive,
  type Binding, type Printer, type Render, type Row, type StoredDesign, type Subscription, type Trigger, type Version,
} from './api';

const C: any = LABEL_CORE;
const DPIS = [152, 203, 300, 600];
const DEVICES = ['simsDistilleryModbus', 'simsCheeseLogix', 'simsFoodPlantOpcua', 'simsAutoPlantMqtt', 'simsMqttFactory'];
const BLANK_ZPL = '^XA\n^CI28\n^FO40,40^A0N,50,40^FD{{productName}}^FS\n^FO40,110^A0N,30,26^FDLOT {{lot}}^FS\n^FO40,160^BY3^BCN,120,Y,N,N^FD{{lot}}^FS\n^XZ\n';

type Form = {
  id: string | null; name: string; description: string; notes: string; site: string; productFamily: string;
  widthIn: number; heightIn: number; dpi: number; template: string; bindings: Binding[];
  trigger: Trigger; printerDeviceId: string; copies: number; active: boolean; sampleText: string;
};

const emptyTrigger = (): Trigger => ({ device: '', mode: 'change', enabled: true, subscription: '', topicFilter: '', keyPath: 'value' });
const blankForm = (): Form => ({
  id: null, name: '', description: '', notes: '', site: '', productFamily: '', widthIn: 4, heightIn: 2, dpi: 203,
  template: BLANK_ZPL, bindings: [], trigger: emptyTrigger(), printerDeviceId: '', copies: 1, active: true, sampleText: '{}',
});
const pretty = (x: unknown) => JSON.stringify(x ?? {}, null, 2);

function formOf(id: string, name: string, description: string | undefined, active: boolean, d: StoredDesign, notes = ''): Form {
  const s = d.stock;
  return {
    id, name, description: description || '', notes, site: d.site || '', productFamily: d.productFamily || '',
    widthIn: Math.round((s.widthDots / s.dpi) * 1000) / 1000, heightIn: Math.round((s.heightDots / s.dpi) * 1000) / 1000, dpi: s.dpi,
    template: d.template, bindings: (d.bindings || []).map((b) => ({ ...b })), trigger: { ...emptyTrigger(), ...(d.trigger || {}) },
    printerDeviceId: d.printerDeviceId || '', copies: d.copies || 1, active, sampleText: pretty(d.samplePayload),
  };
}

/* the save input lib/core.js normalizeDesign takes (the same the seeds use) */
function inputOf(f: Form) {
  let samplePayload: any = {};
  try { samplePayload = JSON.parse(f.sampleText || '{}'); } catch { /* checked separately */ }
  const t = f.trigger;
  const trigger = t.device ? {
    ...t, subscription: t.subscription || undefined, topicFilter: t.topicFilter || undefined,
    everyN: t.mode === 'everyN' ? Number(t.everyN || 1) : undefined,
  } : null;
  return {
    name: f.name, description: f.description, notes: f.notes, site: f.site, productFamily: f.productFamily,
    widthIn: Number(f.widthIn), heightIn: Number(f.heightIn), dpi: Number(f.dpi), template: f.template, bindings: f.bindings,
    trigger, printerDeviceId: f.printerDeviceId || null, copies: Number(f.copies) || 1, samplePayload, active: f.active,
  };
}

export default function App() {
  const [rows, setRows] = useState<Row[]>([]);
  const [search, setSearch] = useState('');
  const [form, setForm] = useState<Form | null>(null);
  const [dirty, setDirty] = useState(false);
  const [versions, setVersions] = useState<Version[]>([]);
  const [renders, setRenders] = useState<Render[]>([]);
  const [printers, setPrinters] = useState<Printer[]>([]);
  const [subs, setSubs] = useState<Subscription[]>([]);
  const [tab, setTab] = useState(0);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<{ sev: 'success' | 'error' | 'info' | 'warning'; msg: string } | null>(null);
  const [previewMode, setPreviewMode] = useState<'sample' | 'event'>('sample');
  const [eventZpl, setEventZpl] = useState<{ zpl: string; note: string; values?: Record<string, unknown>; missing?: string[] } | null>(null);

  const fail = (e: any) => setToast({ sev: 'error', msg: String(e?.message || e) });

  const refresh = useCallback(async (q = search) => {
    try { const r = await listDesigns(q); if (!r.ok) throw new Error(r.error || 'list failed'); setRows(r.rows || []); } catch (e) { fail(e); }
  }, [search]);

  useEffect(() => {
    refresh('');
    lookups().then((r) => { setPrinters(r.printers || []); setSubs(r.subscriptions || []); }).catch(() => { /* lookups are optional */ });
  }, []);

  const open = async (id: string, force = false) => {
    if (!force && dirty && !window.confirm('Discard the unsaved changes?')) return;
    setBusy(true);
    try {
      const r = await getDesign(id);
      if (!r.ok) throw new Error(r.error);
      const live = (r.versions || []).find((v) => v.live) || r.versions?.[0];
      setForm(formOf(r.id, r.name, r.description, r.active, r.design, live?.description || ''));
      setVersions(r.versions || []); setRenders(r.renders || []); setDirty(false); setEventZpl(null); setPreviewMode('sample');
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  const edit = (patch: Partial<Form>) => { setForm((f) => (f ? { ...f, ...patch } : f)); setDirty(true); };
  const editTrigger = (patch: Partial<Trigger>) => setForm((f) => { setDirty(true); return f ? { ...f, trigger: { ...f.trigger, ...patch } } : f; });

  /* checks and the stored design, exactly as the save flow will store it */
  const norm = useMemo(() => (form ? C.normalizeDesign(inputOf(form)) : null), [form]);
  const sampleOk = useMemo(() => { if (!form) return true; try { JSON.parse(form.sampleText || '{}'); return true; } catch { return false; } }, [form?.sampleText]);
  const placeholders: string[] = useMemo(() => (form ? C.placeholders(form.template) : []), [form?.template]);

  /* instant offline preview: each placeholder's sample value, merged with the same code labelsPrint runs */
  const sampleMerge = useMemo(() => (norm ? C.merge(norm.design.template, C.sampleValues(norm.design), C.formatsOf(norm.design)) : null), [norm]);
  const shownZpl = previewMode === 'event' && eventZpl ? eventZpl.zpl : sampleMerge?.zpl || '';

  const syncBindings = () => {
    if (!form) return;
    const have = new Set(form.bindings.map((b) => b.name));
    const add = placeholders.filter((p) => !have.has(p)).map((p) => ({ name: p, path: `fields.${p}`, sample: '', description: '' }));
    if (add.length) edit({ bindings: [...form.bindings, ...add] });
    else setToast({ sev: 'info', msg: 'Every placeholder already has a mapping.' });
  };
  const setBinding = (i: number, patch: Partial<Binding>) => edit({ bindings: form!.bindings.map((b, k) => (k === i ? { ...b, ...patch } : b)) });

  const save = async () => {
    if (!form || !norm) return;
    if (!norm.ok) { setToast({ sev: 'error', msg: norm.errors.join('; ') }); return; }
    if (!sampleOk) { setToast({ sev: 'error', msg: 'The sample data is not valid JSON.' }); return; }
    setBusy(true);
    try {
      const r = await saveDesign(form.id, inputOf(form));
      if (!r.ok) throw new Error((r.errors || ['not saved']).join('; '));
      setToast({ sev: r.warnings?.length ? 'warning' : 'success', msg: `Saved ${r.id} version ${r.number}${r.warnings?.length ? ' - ' + r.warnings.join('; ') : ''}` });
      setDirty(false);
      await refresh();
      await open(r.id!, true);
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  const clone = () => {
    if (!form) return;
    setForm({ ...form, id: null, name: `${form.name} (copy)`, notes: `Cloned from ${form.id || form.name}` });
    setVersions([]); setRenders([]); setDirty(true); setEventZpl(null);
    setToast({ sev: 'info', msg: 'Copy made: change it and Save to create the new design.' });
  };

  const toggleActive = async (row: Row) => {
    try {
      const r = await setActive(row.id, !row.active);
      setToast({ sev: 'success', msg: `${row.name} is now ${r.active ? 'active' : 'inactive'}${r.active ? '' : ': production signals no longer print it'}.` });
      await refresh();
      if (form?.id === row.id) setForm((f) => (f ? { ...f, active: !!r.active } : f));
    } catch (e) { fail(e); }
  };

  const seed = async () => {
    setBusy(true);
    try {
      const r = await seedFormats();
      setToast({ sev: r.warnings?.length ? 'warning' : 'success', msg: `Sample formats: ${r.created.length} created, ${r.existing.length} already there.${r.warnings?.length ? ' ' + r.warnings.join(' ') : ''}` });
      await refresh();
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  /* server preview: the JSONata bindings over a real event (the sample message, or the last label's event) */
  const testWith = async (which: 'sample' | 'last') => {
    if (!form || !norm) return;
    let source: any;
    if (which === 'last') {
      const last = renders.find((r) => r.event);
      if (!last) { setToast({ sev: 'info', msg: 'No printed label yet: the history is empty. Test with the sample instead.' }); return; }
      source = { event: last.event };
    } else {
      if (!sampleOk) { setToast({ sev: 'error', msg: 'The sample data is not valid JSON.' }); return; }
      const s = JSON.parse(form.sampleText || '{}');
      source = s.message !== undefined ? { message: s.message, read: s.read, device: form.trigger.device || undefined } : { event: s.event || s };
    }
    setBusy(true);
    try {
      const r = await previewOnServer(form.id, norm.design, source);
      if (!r.zpl) throw new Error(r.error || 'No ZPL came back.');
      setEventZpl({ zpl: r.zpl, values: r.values, missing: r.missing, note: which === 'last' ? `Last event (${renders[0]?.createdAt || ''})` : 'Sample message' });
      setPreviewMode('event');
      if (r.missing?.length) setToast({ sev: 'warning', msg: `No value for ${r.missing.join(', ')}.` });
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  const print = async () => {
    if (!form?.id) return;
    if (dirty) { setToast({ sev: 'warning', msg: 'Save first: Print now prints the deployed design.' }); return; }
    const printer = form.printerDeviceId || window.prompt('Printer device id (Device of the TCP Printer driver)', printers[0]?.id || '') || '';
    if (!printer) return;
    setBusy(true);
    try {
      const last = renders.find((r) => r.event);
      const s = sampleOk ? JSON.parse(form.sampleText || '{}') : {};
      const src = previewMode === 'event' && last ? { event: last.event } : s.message !== undefined ? { message: s.message, read: s.read } : { values: C.sampleValues(norm!.design) };
      const r = await printNow(form.id, { ...src, printerDeviceId: printer, allowMissing: true });
      setToast({ sev: r.ok ? 'success' : 'error', msg: r.ok ? `Sent to ${printer}${r.renderId ? ', recorded ' + r.renderId : ''}.` : `${r.stage || 'print'}: ${r.error || r.printError}` });
      await open(form.id, true);
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  const filtered = rows;
  /* a value as the label prints it (the binding's format applied, e.g. the GS1 check digit) */
  const shown = (name: string, v: unknown) => {
    const b = norm?.design.bindings.find((x: Binding) => x.name === name);
    return v === null || v === undefined ? '(none)' : b?.format ? String(C.formatValue(v, b.format)) : String(v);
  };
  const subsOfDevice = subs.filter((s) => !form?.trigger.device || s.device === form.trigger.device);

  return (
    <Box sx={{ display: 'flex', height: '100%', minHeight: 600, gap: 1, p: 1, boxSizing: 'border-box' }}>
      {/* list */}
      <Paper variant="outlined" sx={{ width: 300, flexShrink: 0, display: 'flex', flexDirection: 'column' }}>
        <Stack direction="row" spacing={1} sx={{ p: 1 }}>
          <TextField size="small" fullWidth placeholder="Search designs" value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') refresh(search); }} />
          <Button size="small" variant="contained" onClick={() => { if (!dirty || window.confirm('Discard the unsaved changes?')) { setForm(blankForm()); setVersions([]); setRenders([]); setDirty(true); setEventZpl(null); setTab(0); } }}>Add</Button>
        </Stack>
        <Divider />
        <List dense sx={{ flex: 1, overflow: 'auto' }}>
          {filtered.map((r) => (
            <ListItemButton key={r.id} selected={form?.id === r.id} onClick={() => open(r.id)}>
              <ListItemText
                primary={<Stack direction="row" spacing={1} alignItems="center"><span style={{ opacity: r.active ? 1 : 0.55 }}>{r.name}</span>{!r.active && <Chip size="small" label="inactive" />}</Stack>}
                secondary={[r.site, r.productFamily, r.stock ? `${(r.stock.widthDots / r.stock.dpi).toFixed(1)} x ${(r.stock.heightDots / r.stock.dpi).toFixed(1)} in ${r.stock.dpi} dpi` : '', r.source ? `on ${r.source}` : ''].filter(Boolean).join(' | ')}
              />
              <Tooltip title={r.active ? 'Deactivate (signals stop printing it)' : 'Activate'}>
                <Switch size="small" checked={r.active} onClick={(e) => e.stopPropagation()} onChange={() => toggleActive(r)} />
              </Tooltip>
            </ListItemButton>
          ))}
          {!filtered.length && (
            <Box sx={{ p: 2 }}>
              <Typography variant="body2" color="text.secondary" gutterBottom>No label designs yet.</Typography>
              <Button size="small" variant="outlined" onClick={seed} disabled={busy}>Load sample formats</Button>
            </Box>
          )}
        </List>
        <Divider />
        <Box sx={{ p: 1 }}><Button size="small" onClick={seed} disabled={busy}>Load sample formats</Button></Box>
      </Paper>

      {!form ? (
        <Paper variant="outlined" sx={{ flex: 1, p: 3 }}>
          <Typography variant="h6">Label designs</Typography>
          <Typography variant="body2" color="text.secondary">Pick a design on the left, Add a new one, or Load the sample formats (one per simulated factory).</Typography>
        </Paper>
      ) : (
        <>
          {/* editor */}
          <Paper variant="outlined" sx={{ flex: 1, minWidth: 420, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <Stack direction="row" spacing={1} alignItems="center" sx={{ p: 1 }}>
              <Typography variant="subtitle1" sx={{ flex: 1 }} noWrap>{form.name || 'New label design'}{dirty ? ' *' : ''}</Typography>
              <Typography variant="caption" color="text.secondary">{form.id || 'not saved'}</Typography>
              <Button size="small" onClick={clone}>Clone</Button>
              <Button size="small" variant="contained" onClick={save} disabled={busy || !norm?.ok}>Save</Button>
            </Stack>
            {norm && !norm.ok && <Alert severity="error" sx={{ mx: 1 }}>{norm.errors.join('; ')}</Alert>}
            {norm && norm.ok && norm.warnings.length > 0 && <Alert severity="info" sx={{ mx: 1 }}>{norm.warnings.join('; ')}</Alert>}
            <Tabs value={tab} onChange={(_, v) => setTab(v)} variant="scrollable">
              <Tab label="Design" /><Tab label="ZPL" /><Tab label="Mapping" /><Tab label="Sample data" /><Tab label={`History (${renders.length})`} />
            </Tabs>
            <Divider />
            <Box sx={{ flex: 1, overflow: 'auto', p: 2 }}>
              {tab === 0 && (
                <Stack spacing={2} sx={{ maxWidth: 640 }}>
                  <TextField size="small" label="Name" required value={form.name} onChange={(e) => edit({ name: e.target.value })} />
                  <TextField size="small" label="Description" multiline minRows={2} value={form.description} onChange={(e) => edit({ description: e.target.value })} />
                  <Stack direction="row" spacing={2}>
                    <TextField size="small" fullWidth label="Site" value={form.site} onChange={(e) => edit({ site: e.target.value })} />
                    <TextField size="small" fullWidth label="Product family" value={form.productFamily} onChange={(e) => edit({ productFamily: e.target.value })} />
                  </Stack>
                  <Stack direction="row" spacing={2}>
                    <TextField size="small" type="number" label="Width (in)" value={form.widthIn} inputProps={{ step: 0.25, min: 0.25 }} onChange={(e) => edit({ widthIn: Number(e.target.value) })} />
                    <TextField size="small" type="number" label="Height (in)" value={form.heightIn} inputProps={{ step: 0.25, min: 0.25 }} onChange={(e) => edit({ heightIn: Number(e.target.value) })} />
                    <TextField size="small" select label="Print density" value={form.dpi} sx={{ minWidth: 140 }} onChange={(e) => edit({ dpi: Number(e.target.value) })}>
                      {DPIS.map((d) => <MenuItem key={d} value={d}>{d} dpi</MenuItem>)}
                    </TextField>
                    <TextField size="small" type="number" label="Copies" value={form.copies} inputProps={{ min: 1, max: 99 }} onChange={(e) => edit({ copies: Number(e.target.value) })} />
                  </Stack>
                  <TextField size="small" label="Version notes (what changed)" value={form.notes} onChange={(e) => edit({ notes: e.target.value })} />
                  <FormControlLabel control={<Switch checked={form.active} onChange={(e) => edit({ active: e.target.checked })} />} label="Active (production signals print it)" />
                  {versions.length > 0 && (
                    <Box>
                      <Typography variant="subtitle2">Versions</Typography>
                      {versions.map((v) => (
                        <Typography key={v.id} variant="body2" color={v.live ? 'text.primary' : 'text.secondary'}>
                          {v.number} {v.live ? '(live)' : v.deployed ? '' : '(draft)'} - {v.createdAt?.slice(0, 16).replace('T', ' ')} - {v.description}
                        </Typography>
                      ))}
                    </Box>
                  )}
                </Stack>
              )}

              {tab === 1 && (
                <Stack spacing={1}>
                  <Stack direction="row" spacing={0.5} flexWrap="wrap" useFlexGap>
                    <Typography variant="caption" sx={{ mr: 1, alignSelf: 'center' }}>Placeholders:</Typography>
                    {placeholders.map((p) => <Chip key={p} size="small" label={`{{${p}}}`} color={form.bindings.some((b) => b.name === p) ? 'primary' : 'warning'} variant="outlined" />)}
                    {!placeholders.length && <Typography variant="caption" color="text.secondary">none - write {'{{name}}'} inside a ^FD field</Typography>}
                  </Stack>
                  <TextField
                    multiline minRows={22} fullWidth value={form.template} onChange={(e) => edit({ template: e.target.value })}
                    inputProps={{ spellCheck: false, style: { fontFamily: 'Consolas, Menlo, monospace', fontSize: 13, lineHeight: 1.45 } }}
                  />
                  <Typography variant="caption" color="text.secondary">
                    ZPL with {'{{placeholder}}'} values. Values are escaped (^FH) so ^, ~ and _ in data cannot break the label. Formats on the Mapping tab: upper, digits:N, max:N, fixed:N, int, gs1 (adds the GS1 check digit).
                  </Typography>
                </Stack>
              )}

              {tab === 2 && (
                <Stack spacing={2}>
                  <Typography variant="subtitle2">Production signal (what prints the label)</Typography>
                  <Stack direction="row" spacing={2} flexWrap="wrap" useFlexGap>
                    <TextField size="small" select label="Source device" value={form.trigger.device} sx={{ minWidth: 220 }} onChange={(e) => editTrigger({ device: e.target.value })}>
                      <MenuItem value="">(none: manual printing only)</MenuItem>
                      {Array.from(new Set([...DEVICES, ...subs.map((s) => s.device)])).filter(Boolean).map((d) => <MenuItem key={d} value={d}>{d}</MenuItem>)}
                    </TextField>
                    <TextField size="small" label="Subscription key" helperText="the last part of the subscription id, e.g. POST" value={form.trigger.subscription || ''} onChange={(e) => editTrigger({ subscription: e.target.value })}
                      select={subsOfDevice.length > 0} sx={{ minWidth: 220 }}>
                      {subsOfDevice.length > 0 && [<MenuItem key="" value="">(any)</MenuItem>, ...subsOfDevice.map((s) => <MenuItem key={s.id} value={s.key}>{s.key} - {s.name}</MenuItem>)]}
                    </TextField>
                    <TextField size="small" label="MQTT topic filter" helperText="+ and # wildcards" value={form.trigger.topicFilter || ''} sx={{ minWidth: 320 }} onChange={(e) => editTrigger({ topicFilter: e.target.value })} />
                  </Stack>
                  <Stack direction="row" spacing={2} alignItems="flex-start" flexWrap="wrap" useFlexGap>
                    <TextField size="small" select label="Print when" value={form.trigger.mode} sx={{ minWidth: 200 }} onChange={(e) => editTrigger({ mode: e.target.value as Trigger['mode'] })}>
                      <MenuItem value="change">the key changes (one label per posting)</MenuItem>
                      <MenuItem value="everyN">every N counts</MenuItem>
                      <MenuItem value="always">every message</MenuItem>
                    </TextField>
                    {form.trigger.mode === 'change' && <TextField size="small" label="Key path" helperText="e.g. fields.seq or payload.posting,payload.seq" value={form.trigger.keyPath || ''} onChange={(e) => editTrigger({ keyPath: e.target.value })} />}
                    {form.trigger.mode === 'everyN' && <>
                      <TextField size="small" label="Counter path" value={form.trigger.countPath || ''} onChange={(e) => editTrigger({ countPath: e.target.value })} />
                      <TextField size="small" type="number" label="N" value={form.trigger.everyN || 1} onChange={(e) => editTrigger({ everyN: Number(e.target.value) })} />
                    </>}
                    <TextField size="small" select label="Printer" value={form.printerDeviceId} sx={{ minWidth: 240 }} onChange={(e) => edit({ printerDeviceId: e.target.value })}
                      helperText={printers.length ? 'Device of a printer driver' : 'No printer devices yet (README: labelsZebraLine1)'}>
                      <MenuItem value="">(none: record only, do not print)</MenuItem>
                      {printers.map((p) => <MenuItem key={p.id} value={p.id}>{p.name} ({p.driver})</MenuItem>)}
                      {form.printerDeviceId && !printers.some((p) => p.id === form.printerDeviceId) && <MenuItem value={form.printerDeviceId}>{form.printerDeviceId}</MenuItem>}
                    </TextField>
                  </Stack>
                  {(form.trigger.decode || form.trigger.read || form.trigger.ack) && (
                    <Alert severity="info">
                      {form.trigger.decode ? `Decodes ${form.trigger.decode.length} fields from the Modbus words. ` : ''}
                      {form.trigger.read ? `Reads the posting with ${form.trigger.read.functionId}. ` : ''}
                      {form.trigger.ack ? `Acknowledges with ${form.trigger.ack.functionId} after printing.` : ''}
                    </Alert>
                  )}
                  <Divider />
                  <Stack direction="row" alignItems="center">
                    <Typography variant="subtitle2" sx={{ flex: 1 }}>Placeholder mapping (JSONata over the event: value, payload, fields, topic, receivedAt ...)</Typography>
                    <Button size="small" onClick={syncBindings}>Add missing placeholders</Button>
                  </Stack>
                  {form.bindings.map((b, i) => (
                    <Stack key={i} direction="row" spacing={1} alignItems="center">
                      <TextField size="small" label="Placeholder" value={b.name} sx={{ width: 150 }} onChange={(e) => setBinding(i, { name: e.target.value })}
                        error={!placeholders.includes(b.name)} />
                      <TextField size="small" label="Path / expression" value={b.path} sx={{ flex: 2 }} onChange={(e) => setBinding(i, { path: e.target.value })}
                        inputProps={{ style: { fontFamily: 'Consolas, Menlo, monospace', fontSize: 12 } }} />
                      <TextField size="small" label="Format" value={b.format || ''} sx={{ width: 100 }} onChange={(e) => setBinding(i, { format: e.target.value })} />
                      <TextField size="small" label="Sample" value={b.sample} sx={{ flex: 1 }} onChange={(e) => setBinding(i, { sample: e.target.value })} />
                      <IconButton size="small" aria-label="Remove mapping" onClick={() => edit({ bindings: form.bindings.filter((_, k) => k !== i) })}>x</IconButton>
                    </Stack>
                  ))}
                </Stack>
              )}

              {tab === 3 && (
                <Stack spacing={1}>
                  <Typography variant="body2" color="text.secondary">
                    A raw message as the gateway delivers it ({'{ "message": { "topic": <routing key>, "value": ... } }'}), optionally with a device read answer, or an already shaped event. Test with sample runs the mapping on the server.
                  </Typography>
                  <TextField multiline minRows={18} fullWidth value={form.sampleText} error={!sampleOk} helperText={sampleOk ? ' ' : 'Not valid JSON'}
                    onChange={(e) => edit({ sampleText: e.target.value })} inputProps={{ spellCheck: false, style: { fontFamily: 'Consolas, Menlo, monospace', fontSize: 12 } }} />
                </Stack>
              )}

              {tab === 4 && (
                <Stack spacing={1}>
                  {!renders.length && <Typography variant="body2" color="text.secondary">No labels printed from this design yet.</Typography>}
                  {renders.map((r) => (
                    <Paper key={r.id} variant="outlined" sx={{ p: 1 }}>
                      <Stack direction="row" spacing={1} alignItems="center">
                        <Typography variant="body2" sx={{ flex: 1 }}>{r.createdAt?.slice(0, 19).replace('T', ' ')} - v{r.version} - {r.source}</Typography>
                        <Chip size="small" color={r.printed ? 'success' : r.printError ? 'error' : 'default'} label={r.printed ? `printed on ${r.printerDeviceId}` : r.printError ? 'print failed' : 'not printed'} />
                        <Button size="small" onClick={() => { if (r.zpl) { setEventZpl({ zpl: r.zpl, values: r.values, note: `Label ${r.name}` }); setPreviewMode('event'); } }}>Show</Button>
                      </Stack>
                      {r.printError && <Typography variant="caption" color="error">{r.printError}</Typography>}
                      {r.values && <Typography variant="caption" component="div" color="text.secondary" sx={{ wordBreak: 'break-all' }}>{Object.entries(r.values).map(([k, v]) => `${k}=${shown(k, v)}`).join("  ")}</Typography>}
                    </Paper>
                  ))}
                </Stack>
              )}
            </Box>
          </Paper>

          {/* preview */}
          <Paper variant="outlined" sx={{ width: 560, flexShrink: 0, p: 1.5, overflow: 'auto' }}>
            <Stack spacing={1.5}>
              <Stack direction="row" spacing={1} alignItems="center">
                <Typography variant="subtitle1" sx={{ flex: 1 }}>Preview</Typography>
                <ToggleButtonGroup size="small" exclusive value={previewMode} onChange={(_, v) => v && setPreviewMode(v)}>
                  <ToggleButton value="sample">Sample values</ToggleButton>
                  <ToggleButton value="event" disabled={!eventZpl}>Event</ToggleButton>
                </ToggleButtonGroup>
              </Stack>
              <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                <Button size="small" variant="outlined" disabled={busy || !norm?.ok} onClick={() => testWith('sample')}>Test with sample</Button>
                <Button size="small" variant="outlined" disabled={busy || !norm?.ok || !renders.some((r) => r.event)} onClick={() => testWith('last')}>Test with last event</Button>
                <Button size="small" variant="contained" color="secondary" disabled={busy || !form.id} onClick={print}>Print now</Button>
              </Stack>
              {previewMode === 'event' && eventZpl && <Typography variant="caption" color="text.secondary">{eventZpl.note}</Typography>}
              {norm && <LabelPreview zpl={shownZpl} stock={norm.design.stock} />}
              {previewMode === 'sample' && sampleMerge?.missing?.length > 0 && <Alert severity="warning">No sample value for {sampleMerge.missing.join(', ')}.</Alert>}
              {previewMode === 'event' && eventZpl?.values && (
                <Box>
                  <Typography variant="subtitle2">Values from the event</Typography>
                  {Object.entries(eventZpl.values).map(([k, v]) => <Typography key={k} variant="caption" component="div">{k}: {shown(k, v)}</Typography>)}
                </Box>
              )}
              <TextField label="Merged ZPL (what the printer gets)" multiline minRows={6} maxRows={14} value={shownZpl} InputProps={{ readOnly: true }}
                inputProps={{ style: { fontFamily: 'Consolas, Menlo, monospace', fontSize: 11 } }} />
            </Stack>
          </Paper>
        </>
      )}

      <Snackbar open={!!toast} autoHideDuration={toast?.sev === 'error' ? 9000 : 5000} onClose={() => setToast(null)} anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}>
        {toast ? <Alert severity={toast.sev} onClose={() => setToast(null)} sx={{ maxWidth: 720 }}>{toast.msg}</Alert> : <span />}
      </Snackbar>
    </Box>
  );
}
