import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import './App.css';
import { Preview, type ViewId } from './Preview';
import { buildZip, downloadBlob } from './export/zip';
import { layoutPattern, SAMPLE_TILE_SVG, type PatternOptions } from './pattern/layout';
import { parseSvg, type ParsedSvg } from './pattern/svg';
import { DEFAULT_SETTINGS, type BuildInfo, type PartMesh, type Settings, type WorkerRequest, type WorkerResponse } from './types';

type Step = 0 | 1 | 2 | 3;
const STEPS = ['Pattern', 'Shape', 'Print & fit', 'Export'];

interface Loaded {
  name: string;
  svg: ParsedSvg;
}

export default function App() {
  const [step, setStep] = useState<Step>(0);
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [loaded, setLoaded] = useState<Loaded>(() => ({ name: 'Sample hex grid', svg: parseSvg(SAMPLE_TILE_SVG) }));
  const [popt, setPopt] = useState<PatternOptions>({ mode: 'holes', layout: 'tile', grid: 'staggered', widthMm: 8 });
  const [importError, setImportError] = useState<string | null>(null);
  const [view, setView] = useState<ViewId>('formed');

  const [parts, setParts] = useState<PartMesh[] | null>(null);
  const [info, setInfo] = useState<BuildInfo | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [buildError, setBuildError] = useState<string | null>(null);
  const [building, setBuilding] = useState(false);
  const [exporting, setExporting] = useState(false);

  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setSettings((s) => ({ ...s, [k]: v }));

  // ---- Pattern layout (main thread, cheap)
  const laid = useMemo(() => layoutPattern(loaded.svg, popt, settings.baseDiameter / 2), [loaded, popt, settings.baseDiameter]);

  // ---- Geometry worker
  const workerRef = useRef<Worker | null>(null);
  const reqId = useRef(0);
  useEffect(() => {
    const w = new Worker(new URL('./geometry/worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (ev: MessageEvent<WorkerResponse>) => {
      const msg = ev.data;
      if (msg.id !== reqId.current) return; // stale
      setBuilding(false);
      if (msg.type === 'error') {
        setBuildError(msg.message);
        return;
      }
      setBuildError(null);
      setParts(msg.parts);
      setInfo(msg.info);
      setWarnings(msg.warnings);
    };
    workerRef.current = w;
    return () => w.terminate();
  }, []);

  useEffect(() => {
    const t = setTimeout(() => {
      if (!workerRef.current) return;
      const id = ++reqId.current;
      setBuilding(true);
      const req: WorkerRequest = { type: 'build', id, settings, pattern: laid.pattern };
      workerRef.current.postMessage(req);
    }, 250);
    return () => clearTimeout(t);
  }, [settings, laid]);

  // ---- Import
  const onFile = useCallback(async (file: File) => {
    setImportError(null);
    try {
      const svg = parseSvg(await file.text());
      if (!svg.fills.length && !svg.strokes.length) throw new Error('No shapes found in that SVG.');
      setLoaded({ name: file.name.replace(/\.svg$/i, ''), svg });
      const widthMm = svg.mmPerUnit ? svg.viewBox.w * svg.mmPerUnit : settings.baseDiameter;
      setPopt((p) => ({
        ...p,
        layout: 'full',
        widthMm: Math.round(widthMm * 10) / 10,
        mode: svg.fills.length ? 'holes' : 'strokes',
      }));
      setView('formed');
    } catch (e) {
      setImportError(e instanceof Error ? e.message : String(e));
    }
  }, [settings.baseDiameter]);

  const onExport = async () => {
    if (!parts || !info) return;
    setExporting(true);
    try {
      const name = loaded.name.replace(/[^\w-]+/g, '-').toLowerCase() || 'mesh-mold';
      const blob = await buildZip(parts, settings, info, loaded.name);
      downloadBlob(blob, `${name}_dome-${settings.baseDiameter}x${settings.domeHeight}.zip`);
    } finally {
      setExporting(false);
    }
  };

  const a = settings.baseDiameter / 2;

  return (
    <div className="app">
      <aside className="panel">
        <header className="brand">
          <div className="logo" aria-hidden>
            <svg viewBox="0 0 32 32"><path d="M3 22 Q16 2 29 22" fill="none" stroke="currentColor" strokeWidth="2.4" /><path d="M3 26h26" stroke="currentColor" strokeWidth="2.4" /><circle cx="11" cy="16" r="1.6" /><circle cx="16" cy="12.5" r="1.6" /><circle cx="21" cy="16" r="1.6" /></svg>
          </div>
          <div>
            <h1>Mesh Mold Maker</h1>
            <p>Flat SVG mesh → dome mold set</p>
          </div>
        </header>

        <nav className="steps" aria-label="Steps">
          {STEPS.map((label, i) => (
            <button key={label} className={i === step ? 'on' : ''} onClick={() => setStep(i as Step)}>
              <span>{i + 1}</span>
              {label}
            </button>
          ))}
        </nav>

        <div className="body">
          {step === 0 && (
            <section>
              <h2>Import pattern</h2>
              <p className="hint">Filled closed shapes become the holes; everything else is solid strand.</p>
              <DropZone onFile={onFile} />
              {importError && <p className="error">{importError}</p>}
              <div className="loaded">
                <strong>{loaded.name}</strong>
                <span>
                  {loaded.svg.fills.length} filled · {loaded.svg.strokes.length} stroked shapes
                  {loaded.svg.ignoredBackground ? ` · ${loaded.svg.ignoredBackground} background ignored` : ''}
                </span>
                {loaded.name !== 'Sample hex grid' && (
                  <button className="link" onClick={() => { setLoaded({ name: 'Sample hex grid', svg: parseSvg(SAMPLE_TILE_SVG) }); setPopt({ mode: 'holes', layout: 'tile', grid: 'staggered', widthMm: 8 }); }}>
                    Use sample instead
                  </button>
                )}
              </div>

              <Seg label="Pattern is" value={popt.layout} onChange={(v) => setPopt({ ...popt, layout: v })} options={[['full', 'Full layout'], ['tile', 'Tile to repeat']]} />
              {popt.layout === 'tile' && (
                <Seg label="Repeat as" value={popt.grid} onChange={(v) => setPopt({ ...popt, grid: v })} options={[['square', 'Square grid'], ['staggered', 'Hex / staggered']]} />
              )}
              <Num label={popt.layout === 'tile' ? 'Tile width' : 'Pattern width'} unit="mm" value={popt.widthMm} min={1} max={1000} step={0.5} onChange={(v) => setPopt({ ...popt, widthMm: v })} />
              <Seg label="Read the SVG as" value={popt.mode} onChange={(v) => setPopt({ ...popt, mode: v })} options={[['holes', 'Fills are holes'], ['strokes', 'Strokes are strands']]} />
              {laid.truncated && <p className="warn">Pattern is very dense; only the first 8000 shapes are used.</p>}
              <Next onClick={() => setStep(1)} />
            </section>
          )}

          {step === 1 && (
            <section>
              <h2>Pick shape</h2>
              <div className="presets">
                <button className="preset on">Dome<small>spherical cap</small></button>
                {['Hemisphere', 'Cylinder arc', 'Cone', 'Ellipsoid cap'].map((p) => (
                  <button key={p} className="preset" disabled title="Coming in phase 2">{p}<small>phase 2</small></button>
                ))}
              </div>
              <Num label="Base diameter" unit="mm" value={settings.baseDiameter} min={20} max={300} step={1} onChange={(v) => setSettings((s) => ({ ...s, baseDiameter: v, domeHeight: Math.min(s.domeHeight, v / 2) }))} slider />
              <Num label="Height" unit="mm" value={settings.domeHeight} min={2} max={a} step={0.5} onChange={(v) => set('domeHeight', v)} slider />
              <p className="hint">Up to {a.toFixed(1)} mm (a hemisphere). Taller domes stretch the mesh more near the rim.</p>
              {info && <p className="meta">Sphere radius {info.sphereRadius.toFixed(1)} mm · {info.holeCount} openings · {(info.openArea * 100).toFixed(0)}% open</p>}
              <Next onClick={() => setStep(2)} />
            </section>
          )}

          {step === 2 && (
            <section>
              <h2>Print &amp; fit</h2>
              <Num label="Mesh thickness" unit="mm" value={settings.meshThickness} min={0.4} max={4} step={0.1} onChange={(v) => set('meshThickness', v)} />
              <Num label="Minimum strand width" unit="mm" value={settings.minStrand} min={0.4} max={5} step={0.1} onChange={(v) => set('minStrand', v)} />
              <Num label="Clearance" unit="mm" value={settings.clearance} min={0} max={1} step={0.05} onChange={(v) => set('clearance', v)} />
              <Num label="Rim (flange) width" unit="mm" value={settings.flangeWidth} min={6} max={40} step={1} onChange={(v) => set('flangeWidth', v)} />
              <Seg label="Mold material" value={settings.material} onChange={(v) => set('material', v)} options={[['PLA', 'PLA'], ['TPU', 'TPU cavity']]} />
              <Num label="Printer bed size" unit="mm" value={settings.bedSize} min={100} max={600} step={1} onChange={(v) => set('bedSize', v)} />
              <details>
                <summary>Mold details</summary>
                <Num label="Clamp ring thickness" unit="mm" value={settings.ringThickness} min={2} max={15} step={0.5} onChange={(v) => set('ringThickness', v)} />
                <Num label="Alignment pins" unit="" value={settings.pinCount} min={2} max={8} step={1} onChange={(v) => set('pinCount', Math.round(v))} />
                <Num label="Pin diameter" unit="mm" value={settings.pinDiameter} min={2} max={10} step={0.5} onChange={(v) => set('pinDiameter', v)} />
                <Num label="Cavity floor" unit="mm" value={settings.moldFloor} min={2} max={30} step={0.5} onChange={(v) => set('moldFloor', v)} />
                <Num label="Cavity wall" unit="mm" value={settings.moldWall} min={3} max={30} step={0.5} onChange={(v) => set('moldWall', v)} />
                <Num label="Lip rounding" unit="mm" value={settings.edgeRound} min={0} max={6} step={0.25} onChange={(v) => set('edgeRound', v)} />
              </details>
              <button className="link" onClick={() => setSettings(DEFAULT_SETTINGS)}>Reset to defaults</button>
              <Next onClick={() => setStep(3)} />
            </section>
          )}

          {step === 3 && (
            <section>
              <h2>Export</h2>
              {info ? (
                <table className="files">
                  <tbody>
                    <tr><td>piece-A_mesh-blank.stl</td><td>{info.blankDiameter.toFixed(0)} mm, flat</td></tr>
                    <tr><td>piece-A_mold-cavity.stl</td><td>{info.moldDiameter.toFixed(0)} × {info.moldHeight.toFixed(0)} mm, open side up</td></tr>
                    <tr><td>piece-A_mold-plug.stl</td><td>{info.plugHeight.toFixed(0)} mm tall, flat back down</td></tr>
                    <tr><td>clamp-ring.stl</td><td>{settings.ringThickness} mm, flat</td></tr>
                    <tr><td>forming-guide.txt</td><td>steps and part list</td></tr>
                  </tbody>
                </table>
              ) : (
                <p className="hint">Building parts…</p>
              )}
              <button className="primary" disabled={!parts || building || exporting || !!buildError} onClick={onExport}>
                {exporting ? 'Packing zip…' : 'Download zip'}
              </button>
              <p className="hint">Everything is built in your browser; nothing is uploaded.</p>
            </section>
          )}
        </div>

        {(warnings.length > 0 || buildError) && (
          <div className="alerts">
            {buildError && <p className="error">{buildError}</p>}
            {warnings.map((w) => (
              <p key={w} className="warn">{w}</p>
            ))}
          </div>
        )}
      </aside>

      <main className="stage">
        <div className="views" role="tablist">
          {([
            ['formed', 'Formed'],
            ['blank', 'Flat blank'],
            ['assembly', 'Mold set'],
            ['cavity', 'Cavity'],
            ['plug', 'Plug'],
            ['ring', 'Clamp ring'],
          ] as [ViewId, string][]).map(([id, label]) => (
            <button key={id} role="tab" aria-selected={view === id} className={view === id ? 'on' : ''} onClick={() => setView(id)}>
              {label}
            </button>
          ))}
        </div>
        <div className="canvas">
          <Preview parts={parts} view={view} />
          {building && <div className="busy">Building…</div>}
        </div>
        <p className="caption">
          {view === 'formed' && 'Preview of the formed piece (MVP model, no pre-distortion yet).'}
          {view === 'blank' && 'The flat blank you print and heat. Red marks strands thinner than the minimum.'}
          {view === 'assembly' && 'Cavity, blank, clamp ring and plug, exploded in pressing order.'}
          {(view === 'cavity' || view === 'plug' || view === 'ring') && 'Shown as it sits on the print bed.'}
        </p>
      </main>
    </div>
  );
}

// ---------- small controls

function Num(props: { label: string; unit: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void; slider?: boolean }) {
  const { label, unit, value, min, max, step, onChange, slider } = props;
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = (s: string) => {
    const v = parseFloat(s);
    if (Number.isFinite(v)) onChange(Math.min(max, Math.max(min, v)));
    else setText(String(value));
  };
  return (
    <label className="field">
      <span className="lbl">{label}</span>
      {slider && <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(parseFloat(e.target.value))} />}
      <span className="num">
        <input
          type="number"
          inputMode="decimal"
          min={min}
          max={max}
          step={step}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onBlur={(e) => commit(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && commit((e.target as HTMLInputElement).value)}
        />
        {unit && <em>{unit}</em>}
      </span>
    </label>
  );
}

function Seg<T extends string>(props: { label: string; value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="field">
      <span className="lbl">{props.label}</span>
      <div className="seg">
        {props.options.map(([v, l]) => (
          <button key={v} className={v === props.value ? 'on' : ''} onClick={() => props.onChange(v)}>
            {l}
          </button>
        ))}
      </div>
    </div>
  );
}

function Next({ onClick }: { onClick: () => void }) {
  return (
    <button className="next" onClick={onClick}>
      Next →
    </button>
  );
}

function DropZone({ onFile }: { onFile: (f: File) => void }) {
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  return (
    <div
      className={`drop ${over ? 'over' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        const f = e.dataTransfer.files[0];
        if (f) onFile(f);
      }}
      onClick={() => input.current?.click()}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && input.current?.click()}
    >
      <strong>Drop an SVG here</strong>
      <span>or click to choose a file</span>
      <input ref={input} type="file" accept=".svg,image/svg+xml" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) onFile(f); e.target.value = ''; }} />
    </div>
  );
}
