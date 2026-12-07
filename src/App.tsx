import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import './App.css';
import { Preview, viewsFor, type ViewId } from './Preview';
import { buildZip, downloadBlob, exportFiles } from './export/zip';
import { designAspect, layoutPattern, SAMPLE_TILE_SVG, type PatternOptions } from './pattern/layout';
import { parseSvg, type ParsedSvg } from './pattern/svg';
import { DEFAULT_SETTINGS, type BuildInfo, type PartMesh, type ReadMode, type Settings, type ShapeId, type WorkerRequest, type WorkerResponse } from './types';

type Step = 0 | 1 | 2 | 3;
const STEPS = ['Pattern', 'Shape', 'Print & fit', 'Export'];
const SAMPLE_NAME = 'Sample hex grid';
const SAMPLE_OPTS: PatternOptions = { mode: 'holes', layout: 'tile', grid: 'staggered', widthMm: 8, areaW: 100, areaH: 100 };

interface Loaded {
  name: string;
  svg: ParsedSvg;
}

const r1 = (n: number) => Math.round(n * 10) / 10;

export default function App() {
  const [step, setStep] = useState<Step>(0);
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [loaded, setLoaded] = useState<Loaded>(() => ({ name: SAMPLE_NAME, svg: parseSvg(SAMPLE_TILE_SVG) }));
  const [popt, setPopt] = useState<PatternOptions>(SAMPLE_OPTS);
  const [importError, setImportError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [view, setView] = useState<ViewId>('formed');

  const [parts, setParts] = useState<PartMesh[] | null>(null);
  const [info, setInfo] = useState<BuildInfo | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [buildError, setBuildError] = useState<string | null>(null);
  const [building, setBuilding] = useState(false);
  const [exporting, setExporting] = useState(false);

  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setSettings((s) => ({ ...s, [k]: v }));
  const aspect = useMemo(() => designAspect(loaded.svg, popt.mode), [loaded, popt.mode]);
  const designW = popt.layout === 'full' ? popt.widthMm : popt.areaW;
  const designH = popt.layout === 'full' ? popt.widthMm * aspect : popt.areaH;

  // ---- Pattern layout (main thread, cheap)
  const laid = useMemo(() => layoutPattern(loaded.svg, popt, settings.shape === 'dome' ? settings.baseDiameter / 2 : 0), [loaded, popt, settings.shape, settings.baseDiameter]);

  // ---- Geometry worker
  const workerRef = useRef<Worker | null>(null);
  const reqId = useRef(0);
  const lastReq = useRef<{ req: WorkerRequest; retried: boolean } | null>(null);
  const startWorker = useCallback(() => {
    workerRef.current?.terminate();
    const w = new Worker(new URL('./geometry/worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (ev: MessageEvent<WorkerResponse>) => {
      const msg = ev.data;
      if (msg.id !== reqId.current) return; // stale
      if (msg.type === 'error') {
        // The geometry engine can't recover from a WebAssembly fault; restart it and retry once.
        const last = lastReq.current;
        if (/memory|bounds|abort|unreachable/i.test(msg.message) && last && !last.retried) {
          last.retried = true;
          startWorker().postMessage(last.req);
          return;
        }
        setBuilding(false);
        setBuildError(/memory|bounds|abort|unreachable/i.test(msg.message) ? 'The design is too heavy to build at this size. Try a smaller size or turn off strand thickening.' : msg.message);
        return;
      }
      setBuilding(false);
      setBuildError(null);
      setParts(msg.parts);
      setInfo(msg.info);
      setWarnings(msg.warnings);
    };
    workerRef.current = w;
    return w;
  }, []);
  useEffect(() => {
    startWorker();
    return () => workerRef.current?.terminate();
  }, [startWorker]);

  useEffect(() => {
    const t = setTimeout(() => {
      if (!workerRef.current) return;
      const id = ++reqId.current;
      setBuilding(true);
      const req: WorkerRequest = { type: 'build', id, settings, pattern: laid.pattern };
      lastReq.current = { req, retried: false };
      workerRef.current.postMessage(req);
    }, 300);
    return () => clearTimeout(t);
  }, [settings, laid]);

  // keep the selected view valid for the shape's parts
  const views = useMemo(() => viewsFor(parts), [parts]);
  useEffect(() => {
    if (parts && !views.some(([id]) => id === view)) setView('formed');
  }, [views, view, parts]);

  // ---- Import
  const onFile = useCallback(async (file: File) => {
    setImportError(null);
    setImporting(true);
    await new Promise((r) => setTimeout(r, 30)); // let "Reading…" paint
    try {
      const svg = parseSvg(await file.text());
      if (!svg.fills.length && !svg.strokes.length) throw new Error('No shapes found in that SVG.');
      const mode: ReadMode = svg.fills.length ? 'solid' : 'strokes';
      const box = mode === 'solid' ? designBoxWidth(svg) : svg.viewBox.w;
      const natural = svg.mmPerUnit ? box * svg.mmPerUnit : 150;
      setLoaded({ name: file.name.replace(/\.svg$/i, ''), svg });
      setPopt((p) => ({ ...p, mode, layout: 'full', widthMm: r1(natural) }));
      // The dome is always round; an imported design keeps its own outline as a gift box.
      setSettings((p) => (p.shape === 'dome' ? { ...p, shape: 'box' } : p));
      setView('formed');
    } catch (e) {
      setImportError(e instanceof Error ? e.message : String(e));
    } finally {
      setImporting(false);
    }
  }, []);

  const useSample = () => {
    setLoaded({ name: SAMPLE_NAME, svg: parseSvg(SAMPLE_TILE_SVG) });
    setPopt(SAMPLE_OPTS);
    setSettings((s) => ({ ...s, shape: 'dome' }));
  };

  const onExport = async () => {
    if (!parts || !info) return;
    setExporting(true);
    try {
      const base = loaded.name.replace(/[^\w-]+/g, '-').toLowerCase() || 'mesh-mold';
      const blob = await buildZip(parts, settings, info, loaded.name);
      downloadBlob(blob, `${base}_${settings.shape}.zip`);
    } finally {
      setExporting(false);
    }
  };

  const a = settings.baseDiameter / 2;
  const s = settings;

  return (
    <div className="app">
      <aside className="panel">
        <header className="brand">
          <div className="logo" aria-hidden>
            <svg viewBox="0 0 32 32"><path d="M3 22 Q16 2 29 22" fill="none" stroke="currentColor" strokeWidth="2.4" /><path d="M3 26h26" stroke="currentColor" strokeWidth="2.4" /><circle cx="11" cy="16" r="1.6" /><circle cx="16" cy="12.5" r="1.6" /><circle cx="21" cy="16" r="1.6" /></svg>
          </div>
          <div>
            <h1>Mesh Mold Maker</h1>
            <p>Flat SVG mesh → formed part + molds</p>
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
              <p className="hint">Draw the mesh in black: black is plastic, white is open. The design's outline becomes the part's shape.</p>
              <DropZone onFile={onFile} busy={importing} />
              {importError && <p className="error">{importError}</p>}
              <div className="loaded">
                <strong>{loaded.name}</strong>
                <span>
                  {loaded.svg.fills.length} filled · {loaded.svg.strokes.length} stroked shapes
                  {loaded.svg.ignoredBackground ? ` · background ignored` : ''}
                </span>
                {loaded.name !== SAMPLE_NAME && <button className="link" onClick={useSample}>Use sample instead</button>}
              </div>

              <Seg label="Read the SVG as" value={popt.mode} onChange={(v) => setPopt({ ...popt, mode: v })} options={[['solid', 'Black is solid'], ['holes', 'Black is holes'], ['strokes', 'Lines are strands']]} />

              <Seg label="Pattern is" value={popt.layout} onChange={(v) => setPopt({ ...popt, layout: v })} options={[['full', 'Whole design'], ['tile', 'Tile to repeat']]} />

              {popt.layout === 'full' ? (
                <>
                  <div className="pair">
                    <Num label="Width" unit="mm" value={r1(designW)} min={5} max={2000} step={1} onChange={(v) => setPopt({ ...popt, widthMm: v })} />
                    <span className="lock" title="Width and height stay in proportion">🔗</span>
                    <Num label="Height" unit="mm" value={r1(designH)} min={5} max={2000} step={1} onChange={(v) => setPopt({ ...popt, widthMm: v / aspect })} />
                  </div>
                  <p className="hint">Set either one; the other follows the design's proportions.</p>
                </>
              ) : (
                <>
                  <Seg label="Repeat as" value={popt.grid} onChange={(v) => setPopt({ ...popt, grid: v })} options={[['square', 'Square grid'], ['staggered', 'Hex / staggered']]} />
                  <Num label="Tile width" unit="mm" value={popt.widthMm} min={1} max={500} step={0.5} onChange={(v) => setPopt({ ...popt, widthMm: v })} />
                  <div className="pair">
                    <Num label="Area width" unit="mm" value={popt.areaW} min={10} max={2000} step={1} onChange={(v) => setPopt({ ...popt, areaW: v })} />
                    <Num label="Area height" unit="mm" value={popt.areaH} min={10} max={2000} step={1} onChange={(v) => setPopt({ ...popt, areaH: v })} />
                  </div>
                </>
              )}
              {laid.truncated && <p className="warn">Pattern is very dense; only the first 20,000 shapes are used.</p>}
              <Next onClick={() => setStep(1)} />
            </section>
          )}

          {step === 1 && (
            <section>
              <h2>Pick shape</h2>
              <div className="shapes">
                {SHAPES.map((sh) => (
                  <button key={sh.id} className={`shape ${s.shape === sh.id ? 'on' : ''}`} onClick={() => set('shape', sh.id)}>
                    {sh.icon}
                    <strong>{sh.label}</strong>
                    <small>{sh.hint}</small>
                  </button>
                ))}
              </div>

              {s.shape === 'dome' && (
                <>
                  <Num label="Base diameter" unit="mm" value={s.baseDiameter} min={20} max={400} step={1} onChange={(v) => setSettings((p) => ({ ...p, baseDiameter: v, domeHeight: Math.min(p.domeHeight, v / 2) }))} slider />
                  <Num label="Dome height" unit="mm" value={s.domeHeight} min={2} max={a} step={0.5} onChange={(v) => set('domeHeight', v)} slider />
                  {popt.layout === 'full' && (aspect < 0.9 || aspect > 1.1) && (
                    <p className="warn">The dome is always round, so your {r1(designW)} × {r1(designH)} mm design is cut to a circle. To keep its shape, pick Gift box, Curved panel, Full wrap or Flat.</p>
                  )}
                  <p className="hint">The design is cut to the circle. Up to {a.toFixed(0)} mm tall (a hemisphere).</p>
                  {popt.layout === 'full' && Math.abs(designW - s.baseDiameter) > 1 && (
                    <button className="link" onClick={() => setPopt({ ...popt, widthMm: s.baseDiameter })}>Fit design width to the dome ({s.baseDiameter} mm)</button>
                  )}
                </>
              )}
              {s.shape === 'box' && (
                <>
                  <Seg label="Pieces" value={String(s.boxHalves) as '1' | '2'} onChange={(v) => set('boxHalves', v === '2' ? 2 : 1)} options={[['2', 'Two halves (opens)'], ['1', 'One piece']]} />
                  <Num label={s.boxHalves === 2 ? 'Depth of each half' : 'Depth'} unit="mm" value={s.boxDepth} min={3} max={Math.max(5, r1(Math.min(designW, designH) * 0.65))} step={0.5} onChange={(v) => set('boxDepth', v)} slider />
                  {s.boxHalves === 2 && (
                    <Seg label="Hinge side" value={s.hingeSide} onChange={(v) => set('hingeSide', v)} options={[['bottom', 'Bottom'], ['top', 'Top'], ['left', 'Left'], ['right', 'Right']]} />
                  )}
                  <p className="hint">
                    The mesh puffs out following your outline ({r1(designW)} × {r1(designH)} mm), with a thin rim around it.
                    {s.boxHalves === 2 ? " Two halves close rim to rim: a tongue on the top half's rim locks into a groove on the bottom's, with hinge rings on one side. Opposite them, a key under the top half's thumb lip drops into a notch in the bottom half's catch tab; push up on the end of the lip to open. Use the Open view to see it swing." : ''}
                  </p>
                </>
              )}
              {s.shape === 'bend' && (
                <>
                  <Seg label="Bend along" value={s.bendAlong} onChange={(v) => set('bendAlong', v)} options={[['width', `Width (${r1(designW)} mm)`], ['height', `Height (${r1(designH)} mm)`]]} />
                  <Num label="Curve" unit="°" value={s.bendAngle} min={10} max={180} step={1} onChange={(v) => set('bendAngle', v)} slider />
                  <p className="hint">How much of a circle the panel wraps: 180° is a half pipe. Bending doesn't stretch the mesh, so the design stays exactly as drawn.</p>
                </>
              )}
              {s.shape === 'wrap' && (
                <>
                  <Seg label="Wrap along" value={s.wrapAlong} onChange={(v) => set('wrapAlong', v)} options={[['width', `Width (${r1(designW)} mm)`], ['height', `Height (${r1(designH)} mm)`]]} />
                  <Num label="Glue tab" unit="mm" value={s.wrapOverlap} min={0} max={20} step={0.5} onChange={(v) => set('wrapOverlap', v)} slider />
                  <p className="hint">The band rolls into a ring around a printed mandrel; its length sets the diameter. The glue tab overlaps the other end at the seam.</p>
                </>
              )}
              {s.shape === 'flat' && <p className="hint">No forming: you get the flat mesh only, at the size you set.</p>}

              {info && (
                <p className="meta">
                  {info.notes.map((n) => <span key={n}>{n}<br /></span>)}
                  {info.holeCount ? `${info.holeCount} openings · ${(info.openArea * 100).toFixed(0)}% open` : ''}
                </p>
              )}
              <Next onClick={() => setStep(2)} />
            </section>
          )}

          {step === 2 && (
            <section>
              <h2>Print &amp; fit</h2>
              <Num label="Mesh thickness" unit="mm" value={s.meshThickness} min={0.4} max={4} step={0.1} onChange={(v) => set('meshThickness', v)} />
              <Num label="Minimum strand width" unit="mm" value={s.minStrand} min={0.4} max={5} step={0.1} onChange={(v) => set('minStrand', v)} />
              <Num label="Line weight" unit="mm" value={s.strandAdjust} min={-0.6} max={1.5} step={0.05} onChange={(v) => set('strandAdjust', v)} slider />
              <p className="hint">Makes every strand thinner (−) or thicker (+) than drawn. The minimum width below still applies.</p>
              <Seg label="Thinner strands" value={s.autoThicken ? 'on' : 'off'} onChange={(v) => set('autoThicken', v === 'on')} options={[['on', 'Thicken to minimum'], ['off', 'Leave as drawn']]} />
              <Num label="Solid edge" unit="mm" value={s.edgeBorder} min={0} max={10} step={0.5} onChange={(v) => set('edgeBorder', v)} />
              <Num label="Clearance" unit="mm" value={s.clearance} min={0} max={1} step={0.05} onChange={(v) => set('clearance', v)} />
              {s.shape === 'dome' && (
                <Num label="Clamp rim width" unit="mm" value={s.flangeWidth} min={6} max={40} step={1} onChange={(v) => set('flangeWidth', v)} />
              )}
              {s.shape === 'box' && (
                <>
                  <Num label="Rim width" unit="mm" value={s.boxRim} min={3} max={12} step={0.5} onChange={(v) => set('boxRim', v)} />
                  <Num label="Rim thickness" unit="mm" value={s.rimThickness} min={1} max={4} step={0.1} onChange={(v) => set('rimThickness', v)} />
                  {s.boxHalves === 2 && <p className="hint">The top half's rim has a raised tongue that snaps into a groove in the bottom half's rim. Keep the rim at least 1.5 mm thick for a full-depth groove.</p>}
                </>
              )}
              {s.shape !== 'flat' && <Seg label="Mold material" value={s.material} onChange={(v) => set('material', v)} options={[['PLA', 'PLA'], ['TPU', 'TPU cavity']]} />}
              <Num label="Printer bed size" unit="mm" value={s.bedSize} min={100} max={600} step={1} onChange={(v) => set('bedSize', v)} />
              {s.shape !== 'flat' && (
                <details>
                  <summary>Mold details</summary>
                  {(s.shape === 'dome' || s.shape === 'box') && (
                    <>
                      <Num label="Clamp ring thickness" unit="mm" value={s.ringThickness} min={2} max={15} step={0.5} onChange={(v) => set('ringThickness', v)} />
                      <Num label="Alignment pins" unit="" value={s.pinCount} min={2} max={8} step={1} onChange={(v) => set('pinCount', Math.round(v))} />
                      <Num label="Pin diameter" unit="mm" value={s.pinDiameter} min={2} max={10} step={0.5} onChange={(v) => set('pinDiameter', v)} />
                    </>
                  )}
                  <Num label="Mold floor" unit="mm" value={s.moldFloor} min={2} max={30} step={0.5} onChange={(v) => set('moldFloor', v)} />
                  <Num label="Mold wall" unit="mm" value={s.moldWall} min={3} max={30} step={0.5} onChange={(v) => set('moldWall', v)} />
                  {s.shape === 'dome' && <Num label="Lip rounding" unit="mm" value={s.edgeRound} min={0} max={6} step={0.25} onChange={(v) => set('edgeRound', v)} />}
                </details>
              )}
              <button className="link" onClick={() => setSettings({ ...DEFAULT_SETTINGS, shape: s.shape })}>Reset to defaults</button>
              <Next onClick={() => setStep(3)} />
            </section>
          )}

          {step === 3 && (
            <section>
              <h2>Export</h2>
              {info && parts ? (
                <table className="files">
                  <tbody>
                    {exportFiles(parts, settings).map((f) => {
                      const d = info.dims[f.id];
                      return (
                        <tr key={f.name}>
                          <td>{f.name}</td>
                          <td>
                            {f.qty > 1 ? `print ${f.qty} · ` : ''}
                            {d ? `${d[0].toFixed(0)}×${d[1].toFixed(0)}×${d[2].toFixed(0)} mm` : ''}
                          </td>
                        </tr>
                      );
                    })}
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
          {views.map(([id, label]) => (
            <button key={id} role="tab" aria-selected={view === id} className={view === id ? 'on' : ''} onClick={() => setView(id)}>
              {label}
            </button>
          ))}
        </div>
        <div className="canvas">
          <Preview parts={parts} view={view} />
          {(building || importing) && <div className="busy">{importing ? 'Reading SVG…' : 'Building…'}</div>}
        </div>
        <p className="caption">{CAPTIONS[view]}</p>
      </main>
    </div>
  );
}

function designBoxWidth(svg: ParsedSvg) {
  let minX = Infinity, maxX = -Infinity;
  for (const sh of svg.fills) for (const c of sh) for (const [x] of c) { if (x < minX) minX = x; if (x > maxX) maxX = x; }
  return maxX > minX ? maxX - minX : svg.viewBox.w;
}

const CAPTIONS: Record<ViewId, string> = {
  formed: 'The finished piece after forming.',
  open: 'The box swung open on its hinge.',
  blank: 'The flat mesh you print, as it sits on the bed (gift box: top half with its tongue on the left, bottom half with the groove on the right; the thumb lip and its key are on the top half, the catch tab and its notch on the bottom). Red marks strands still thinner than the minimum.',
  assembly: 'The mold set, exploded in the order you use it.',
  cavity: 'Shown as it sits on the print bed.',
  plug: 'Shown as it sits on the print bed.',
  ring: 'Shown as it sits on the print bed.',
  hinge: 'Split rings that join the hinge holes. Shown as they sit on the print bed.',
  mandrel: 'Shown as it sits on the print bed.',
  shell: 'Shown as it sits on the print bed. Print two.',
};

const icon = (d: ReactNode) => (
  <svg viewBox="0 0 48 32" className="ico" aria-hidden fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">{d}</svg>
);

const SHAPES: { id: ShapeId; label: string; hint: string; icon: ReactNode }[] = [
  { id: 'dome', label: 'Dome', hint: 'round, trims to a circle', icon: icon(<><path d="M6 26 Q24 -2 42 26" /><path d="M3 26h42" /></>) },
  { id: 'box', label: 'Gift box', hint: 'puffy, opens', icon: icon(<><path d="M4 17 C4 6 14 5 24 5 C34 5 44 6 44 17" /><path d="M4 19 C4 30 14 31 24 31 C34 31 44 30 44 19" opacity="0.5" /><path d="M2 18h44" /></>) },
  { id: 'bend', label: 'Curved panel', hint: 'bends, no stretch', icon: icon(<><path d="M6 24 A22 22 0 0 1 42 24" /><path d="M10 24 A18 18 0 0 1 38 24" opacity="0.4" /></>) },
  { id: 'wrap', label: 'Full wrap', hint: 'ring / lantern', icon: icon(<><ellipse cx="24" cy="8" rx="12" ry="4" /><path d="M12 8v16M36 8v16" /><path d="M12 24a12 4 0 0 0 24 0" /></>) },
  { id: 'flat', label: 'Flat', hint: 'no forming', icon: icon(<><path d="M4 20 L18 12 L44 12 L30 20 Z" /></>) },
];

// ---------- small controls

function Num(props: { label: string; unit: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void; slider?: boolean }) {
  const { label, unit, value, min, max, step, onChange, slider } = props;
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = (str: string) => {
    const v = parseFloat(str);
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

function DropZone({ onFile, busy }: { onFile: (f: File) => void; busy: boolean }) {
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
      <strong>{busy ? 'Reading SVG…' : 'Drop an SVG here'}</strong>
      <span>or click to choose a file</span>
      <input ref={input} type="file" accept=".svg,image/svg+xml" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) onFile(f); e.target.value = ''; }} />
    </div>
  );
}
