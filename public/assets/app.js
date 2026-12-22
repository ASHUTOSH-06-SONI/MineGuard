import { ADC_MAX, HELMET_PACKET_EXAMPLE, RAW_THRESHOLDS, watchHelmet } from './live.js';

const params = new URLSearchParams(window.location.search);
const demo = params.get('mode') === 'demo';
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const byId = (id) => document.getElementById(id);
const setText = (id, value) => {
  const element = byId(id);
  const text = String(value);
  if (element.textContent !== text) element.textContent = text;
};

const state = {
  autoNoise: true,
  uptime: 0,
  lastLevel: null,
  sensors: demo ? {
    hr: 76,
    spo2: 98,
    mq7: 12,
    mq4: 320,
    mq135: 145,
    temp: 26.5,
    hum: 58
  } : {},
  targets: {
    hr: 76,
    spo2: 98,
    mq7: 12,
    mq4: 320,
    mq135: 145,
    temp: 26.5,
    hum: 58
  },
  fusion: { level: null },
  history: { gas: [], bio: [], temp: [] }
};

const SCENARIOS = {
  safe: {
    targets: { hr: 76, spo2: 98, mq7: 12, mq4: 320, mq135: 145, temp: 26.5, hum: 58 },
    chat: '§a[SAFE SHAFT] §fDeepslate sector -64 nominal. Torchlight steady.'
  },
  gas: {
    targets: { hr: 114, spo2: 93, mq7: 68, mq4: 3350, mq135: 540, temp: 29.5, hum: 64 },
    chat: '§e[GAS POCKET] §fMethane (CH4) & CO seeping from coal seam!'
  },
  heat: {
    targets: { hr: 136, spo2: 93, mq7: 19, mq4: 420, mq135: 230, temp: 41.5, hum: 87 },
    chat: '§6[LAVA HEAT] §fMagma pocket proximity! Thermal strain & tachycardia!'
  },
  critical: {
    targets: { hr: 156, spo2: 86, mq7: 138, mq4: 5450, mq135: 860, temp: 45.0, hum: 91 },
    chat: '§c[CRITICAL HAZARD] §fMulti-gas toxic breach + Hypoxia! Evacuate shaft!'
  }
};

// =========================================================================
// 2. WEIGHTED SENSOR FUSION ENGINE (45% GAS | 35% VITALS | 20% CLIMATE)
// =========================================================================
function computeFusion() {
  const s = state.sensors;

  const rCO = Math.min(100, Math.max(0, ((s.mq7 - 10) / 100) * 100));
  const rCH4 = Math.min(100, Math.max(0, ((s.mq4 - 200) / 4800) * 100));
  const rAQ = Math.min(100, Math.max(0, ((s.mq135 - 120) / 680) * 100));
  const gasRisk = Math.round(Math.min(100, Math.max(rCO, rCH4, rAQ) * 0.65 + (rCO * 0.4 + rCH4 * 0.4 + rAQ * 0.2) * 0.35));

  let rHR = 0;
  if (s.hr > 100) rHR = Math.min(100, ((s.hr - 95) / 50) * 100);
  else if (s.hr < 55) rHR = Math.min(100, ((55 - s.hr) / 18) * 100);

  let rSpO2 = s.spo2 < 96 ? Math.min(100, ((96 - s.spo2) / 8) * 100) : 0;
  const bioRisk = Math.round(Math.min(100, Math.max(rHR, rSpO2) * 0.7 + ((rHR + rSpO2) / 2) * 0.3));

  const rTemp = Math.min(100, Math.max(0, ((s.temp - 27) / 16) * 100));
  const rHum = Math.min(100, Math.max(0, ((s.hum - 65) / 30) * 100));
  const envRisk = Math.round(Math.min(100, rTemp * 0.7 + rHum * 0.3));

  let score = Math.round(gasRisk * 0.45 + bioRisk * 0.35 + envRisk * 0.20);

  const reasons = [];
  if (s.mq4 >= 5000) reasons.push(`Explosive CH4 (${Math.round(s.mq4)} ppm)`);
  else if (s.mq4 >= 1000) reasons.push(`Methane Pocket (${Math.round(s.mq4)} ppm)`);

  if (s.mq7 >= 100) reasons.push(`Lethal CO (${Math.round(s.mq7)} ppm)`);
  else if (s.mq7 >= 35) reasons.push(`Elevated CO (${Math.round(s.mq7)} ppm)`);

  if (s.mq135 >= 750) reasons.push(`Toxic Fumes (${Math.round(s.mq135)} ppm)`);
  else if (s.mq135 >= 400) reasons.push(`Poor Air (${Math.round(s.mq135)} ppm)`);

  if (s.spo2 < 92) reasons.push(`Hypoxia SpO2 ${Math.round(s.spo2)}%`);
  else if (s.spo2 < 95) reasons.push(`Low SpO2 ${Math.round(s.spo2)}%`);

  if (s.hr >= 130) reasons.push(`Tachycardia ${Math.round(s.hr)} BPM`);
  else if (s.hr >= 110) reasons.push(`High HR ${Math.round(s.hr)} BPM`);

  if (s.temp >= 40) reasons.push(`Lava Heat ${s.temp.toFixed(1)}°C`);
  else if (s.temp >= 34) reasons.push(`High Temp ${s.temp.toFixed(1)}°C`);

  if (s.mq7 >= 100 || s.mq4 >= 5000 || s.spo2 < 91 || (s.temp >= 40 && s.hr >= 130)) {
    score = Math.max(score, 84);
  } else if (reasons.length >= 2) {
    score = Math.max(score, 50);
  }

  let level = 'SAFE';
  if (score >= 70) level = 'CRITICAL';
  else if (score >= 38 || reasons.length > 0) level = 'CAUTION';

  state.fusion = {
    score,
    level,
    gasRisk,
    bioRisk,
    envRisk,
    reason: reasons.length ? reasons.join(' + ') : 'All shaft sensors & miner vitals nominal.'
  };
}

// =========================================================================
// 3. MINECRAFT PIXEL HEARTS & OXYGEN BUBBLES RENDERER
// =========================================================================
function renderPixelHearts(hr) {
  const container = document.getElementById('mc-hearts-row');
  // Map healthy HR (60-95) to 10 hearts; high strain reduces active hearts
  let activeHearts = hr == null ? 0 : 10;
  if (hr >= 150) activeHearts = 3;
  else if (hr >= 135) activeHearts = 5;
  else if (hr >= 115) activeHearts = 7;
  else if (hr >= 100) activeHearts = 9;

  const beatScale = (Math.floor(Date.now() / (60000 / Math.max(50, hr))) % 2 === 0) ? 'scale-110' : 'scale-100';
  let html = '';
  for (let i = 0; i < 10; i++) {
    const filled = i < activeHearts;
    const fillMain = filled ? '#ef4444' : '#27272a';
    const fillHighlight = filled ? '#fca5a5' : '#3f3f46';
    html += `
      <svg class="w-3.5 h-3.5 sm:w-4 sm:h-4 transition-transform ${filled ? beatScale : ''}" viewBox="0 0 9 9" shape-rendering="crispEdges">
        <path d="M1 1h2v1h1v1h1V2h1V1h2v1h1v3H8v1H7v1H6v1H5v1H4V8H3V7H2V6H1V5H0V2h1V1z" fill="#09090b"/>
        <path d="M1 2h2v1h1v1h1V3h1V2h2v3H7v1H6v1H5v1H4V7H3V6H2V5H1V2z" fill="${fillMain}"/>
        <rect x="2" y="2" width="1" height="1" fill="${fillHighlight}"/>
      </svg>`;
  }
  container.innerHTML = html;
}

function renderPixelBubbles(spo2) {
  const container = document.getElementById('mc-bubbles-row');
  // 100% -> 10 bubbles, 90% -> 0 bubbles
  const activeBubbles = Math.max(0, Math.min(10, Math.round((spo2 - 89) * 1.0)));
  let html = '';
  for (let i = 0; i < 10; i++) {
    if (i < activeBubbles) {
      html += `
        <svg class="w-3.5 h-3.5 sm:w-4 sm:h-4" viewBox="0 0 9 9" shape-rendering="crispEdges">
          <rect x="2" y="0" width="5" height="9" fill="#0284c7"/>
          <rect x="0" y="2" width="9" height="5" fill="#0284c7"/>
          <rect x="1" y="1" width="7" height="7" fill="#38bdf8"/>
          <rect x="2" y="2" width="2" height="2" fill="#e0f2fe"/>
        </svg>`;
    } else {
      // Popped bubble outline
      html += `
        <svg class="w-3.5 h-3.5 sm:w-4 sm:h-4 opacity-45" viewBox="0 0 9 9" shape-rendering="crispEdges">
          <rect x="2" y="1" width="1" height="1" fill="#94a3b8"/>
          <rect x="6" y="1" width="1" height="1" fill="#94a3b8"/>
          <rect x="1" y="4" width="1" height="1" fill="#94a3b8"/>
          <rect x="7" y="4" width="1" height="1" fill="#94a3b8"/>
          <rect x="3" y="7" width="3" height="1" fill="#94a3b8"/>
        </svg>`;
    }
  }
  container.innerHTML = html;
}

// =========================================================================
// 4. FULL-SCREEN MINECRAFT UNDERGROUND MINESHAFT CANVAS (60 FPS)
// =========================================================================
const mineCanvas = document.getElementById('mine-world-canvas');
const mineCtx = mineCanvas.getContext('2d');

let mineWidth = 0;
let mineHeight = 0;
const TILE = 32; // Voxel block size in pixels
let worldGrid = [];
let particles = [];
let minecartX = 0;
let minecartDir = 1;
let frameTick = 0;

// Block IDs: 0=Air(Shaft), 1=Stone, 2=Cobble, 3=Deepslate, 4=Coal, 5=Gold, 6=Diamond, 7=Redstone, 8=OakPlank, 9=Lava
function buildMineWorld() {
  mineWidth = window.innerWidth;
  mineHeight = window.innerHeight;
  mineCanvas.width = mineWidth;
  mineCanvas.height = mineHeight;

  const cols = Math.ceil(mineWidth / TILE) + 2;
  const rows = Math.ceil(mineHeight / TILE) + 2;
  worldGrid = [];

  const floorRow = Math.floor(rows * 0.74);
  const ceilingRow = Math.floor(rows * 0.28);

  for (let r = 0; r < rows; r++) {
    const rowArr = [];
    for (let c = 0; c < cols; c++) {
      if (r >= floorRow + 2) {
        // Bottom lava pockets & deepslate
        rowArr.push((r === rows - 2 && (c % 7 === 2 || c % 7 === 3)) ? 9 : 3);
      } else if (r === floorRow || r === floorRow + 1) {
        rowArr.push(r === floorRow ? 2 : 3);
      } else if (r > ceilingRow && r < floorRow) {
        // Open mineshaft tunnel with periodic oak support beams
        if (c % 9 === 0) {
          rowArr.push(8); // Vertical oak support pillar
        } else {
          rowArr.push(0); // Open shaft air
        }
      } else if (r === ceilingRow) {
        // Oak crossbeam ceiling every 9 blocks, otherwise stone
        rowArr.push((c % 9 === 0 || c % 9 === 1 || c % 9 === 8) ? 8 : 1);
      } else {
        // Upper rock strata with glowing ores
        const hash = Math.abs(Math.sin(r * 12.9898 + c * 78.233) * 43758.5453) % 1;
        if (hash < 0.06) rowArr.push(4);       // Coal
        else if (hash < 0.09) rowArr.push(7);  // Redstone
        else if (hash < 0.115) rowArr.push(5); // Gold
        else if (hash < 0.13) rowArr.push(6);  // Diamond
        else if (hash < 0.35) rowArr.push(2);  // Cobblestone
        else rowArr.push(r < 3 ? 3 : 1);
      }
    }
    worldGrid.push(rowArr);
  }

  // Initialize ambient particles
  particles = Array.from({ length: 55 }, () => spawnParticle());
}

function spawnParticle() {
  return {
    x: Math.random() * mineWidth,
    y: Math.random() * mineHeight,
    vx: (Math.random() - 0.5) * 0.7,
    vy: -0.3 - Math.random() * 0.8,
    size: Math.random() > 0.5 ? 4 : 6,
    alpha: 0.3 + Math.random() * 0.7,
    life: Math.random() * 100
  };
}

function drawVoxelBlock(ctx, x, y, type, hazardLevel) {
  if (type === 0) {
    // Dark underground stone backwall
    ctx.fillStyle = '#121318';
    ctx.fillRect(x, y, TILE, TILE);
    ctx.fillStyle = '#171920';
    ctx.fillRect(x + 2, y + 2, 12, 12);
    ctx.fillRect(x + 18, y + 16, 10, 10);
    return;
  }

  // Base block fill
  const baseColors = {
    1: '#4b5563', // Stone
    2: '#374151', // Cobblestone
    3: '#1f2937', // Deepslate
    4: '#4b5563', // Coal Ore
    5: '#4b5563', // Gold Ore
    6: '#4b5563', // Diamond Ore
    7: '#4b5563', // Redstone Ore
    8: '#78350f', // Oak Wood Plank
    9: '#ea580c'  // Lava
  };

  ctx.fillStyle = baseColors[type] || '#374151';
  ctx.fillRect(x, y, TILE, TILE);

  // Pixel block bevel & texture speckles
  ctx.fillStyle = 'rgba(255,255,255,0.08)';
  ctx.fillRect(x, y, TILE, 3);
  ctx.fillStyle = 'rgba(0,0,0,0.32)';
  ctx.fillRect(x, y + TILE - 3, TILE, 3);

  if (type === 8) {
    // Oak wood grain lines
    ctx.fillStyle = '#451a03';
    ctx.fillRect(x + 6, y, 2, TILE);
    ctx.fillRect(x + 22, y, 2, TILE);
  } else if (type === 9) {
    // Animated Lava flow
    const shift = Math.floor(Math.sin(frameTick * 0.08 + x) * 4);
    ctx.fillStyle = '#facc15';
    ctx.fillRect(x + 4 + shift, y + 6, 12, 6);
    ctx.fillStyle = '#ef4444';
    ctx.fillRect(x + 10 - shift, y + 18, 16, 8);
  } else if (type >= 4 && type <= 7) {
    // Ore crystal flecks
    const oreColors = { 4: '#09090b', 5: '#facc15', 6: '#22d3ee', 7: '#ef4444' };
    ctx.fillStyle = oreColors[type];
    ctx.fillRect(x + 6, y + 6, 6, 6);
    ctx.fillRect(x + 18, y + 10, 6, 4);
    ctx.fillRect(x + 10, y + 20, 8, 6);

    // Redstone ore pulses brighter during CAUTION / CRITICAL
    if (type === 7 && hazardLevel !== 'SAFE') {
      ctx.fillStyle = 'rgba(239, 68, 68, 0.45)';
      ctx.fillRect(x, y, TILE, TILE);
    }
  }
}

function drawPixelTorch(ctx, x, y, hazardLevel) {
  // Torch wooden stick
  ctx.fillStyle = '#78350f';
  ctx.fillRect(x + 13, y + 12, 6, 16);

  // Flame color reacts to hazard state
  let outerFlame = '#f59e0b';
  let innerFlame = '#fef08a';
  let glowColor = 'rgba(251, 191, 36, 0.22)';

  if (hazardLevel === 'CRITICAL') {
    const strobe = Math.floor(frameTick / 8) % 2 === 0;
    outerFlame = strobe ? '#ef4444' : '#991b1b';
    innerFlame = strobe ? '#fca5a5' : '#ef4444';
    glowColor = strobe ? 'rgba(239, 68, 68, 0.35)' : 'rgba(127, 29, 29, 0.15)';
  } else if (hazardLevel === 'CAUTION') {
    outerFlame = '#d97706';
    innerFlame = '#fde047';
    glowColor = 'rgba(245, 158, 11, 0.26)';
  }

  const flicker = Math.sin(frameTick * 0.25 + x) * 2;
  // Radial pixel light halo
  const grad = ctx.createRadialGradient(x + 16, y + 10, 4, x + 16, y + 10, 95 + flicker * 3);
  grad.addColorStop(0, glowColor);
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(x - 84, y - 84, 200, 200);

  // Flame pixels
  ctx.fillStyle = outerFlame;
  ctx.fillRect(x + 12, y + 5 + flicker * 0.4, 8, 8);
  ctx.fillStyle = innerFlame;
  ctx.fillRect(x + 14, y + 7 + flicker * 0.4, 4, 4);
}

function drawMinecart(ctx, x, floorY, hazardLevel) {
  // Iron Rails along floor
  ctx.fillStyle = '#94a3b8';
  ctx.fillRect(0, floorY - 4, mineWidth, 4);
  ctx.fillStyle = '#78350f';
  for (let rx = 0; rx < mineWidth; rx += 16) {
    ctx.fillRect(rx, floorY - 2, 8, 3);
  }

  // Minecart body
  const cartY = floorY - 26;
  ctx.fillStyle = '#475569';
  ctx.fillRect(x, cartY, 44, 18);
  ctx.fillStyle = '#64748b';
  ctx.fillRect(x + 2, cartY + 2, 40, 4);
  ctx.fillStyle = '#1e293b';
  ctx.fillRect(x + 4, cartY + 8, 36, 8);

  // Cargo inside minecart (glowing ores or redstone warning blocks)
  ctx.fillStyle = hazardLevel === 'CRITICAL' ? '#ef4444' : '#22d3ee';
  ctx.fillRect(x + 8, cartY - 4, 10, 6);
  ctx.fillStyle = '#facc15';
  ctx.fillRect(x + 22, cartY - 3, 12, 5);

  // Wheels
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(x + 6, floorY - 9, 8, 6);
  ctx.fillRect(x + 30, floorY - 9, 8, 6);
}

function drawPixelMiner(ctx, centerX, floorY, hazardLevel) {
  const bob = hazardLevel === 'CRITICAL'
    ? Math.sin(frameTick * 0.45) * 3 // Shaking / coughing
    : Math.sin(frameTick * 0.1) * 2; // Steady breathing

  const baseX = Math.floor(centerX - 24);
  const baseY = Math.floor(floorY - 96 + bob);

  // Visor / Headlamp beam cone
  let beamColor = 'rgba(16, 185, 129, 0.22)';
  let visorHex = '#10b981';
  if (hazardLevel === 'CAUTION') {
    beamColor = 'rgba(245, 158, 11, 0.28)';
    visorHex = '#f59e0b';
  } else if (hazardLevel === 'CRITICAL') {
    beamColor = 'rgba(239, 68, 68, 0.36)';
    visorHex = '#ef4444';
  } else if (hazardLevel == null) {
    beamColor = 'rgba(148, 163, 184, 0.15)';
    visorHex = '#94a3b8';
  }

  ctx.fillStyle = beamColor;
  ctx.beginPath();
  ctx.moveTo(baseX + 36, baseY + 12);
  ctx.lineTo(baseX + 210, baseY - 35);
  ctx.lineTo(baseX + 210, baseY + 75);
  ctx.closePath();
  ctx.fill();

  // Legs (Dark Miner Trousers + Boots)
  ctx.fillStyle = '#1e3a8a';
  ctx.fillRect(baseX + 12, baseY + 62, 10, 26);
  ctx.fillRect(baseX + 26, baseY + 62, 10, 26);
  ctx.fillStyle = '#18181b';
  ctx.fillRect(baseX + 10, baseY + 86, 13, 8);
  ctx.fillRect(baseX + 25, baseY + 86, 13, 8);

  // Torso (High-Vis Mining Vest over Charcoal Shirt)
  ctx.fillStyle = '#27272a';
  ctx.fillRect(baseX + 10, baseY + 32, 28, 30);
  // Reflective Yellow/Orange Safety Stripes
  ctx.fillStyle = '#facc15';
  ctx.fillRect(baseX + 12, baseY + 34, 6, 26);
  ctx.fillRect(baseX + 30, baseY + 34, 6, 26);
  ctx.fillRect(baseX + 12, baseY + 48, 24, 5);

  // Arms (Holding Pickaxe / Sensor Scanner)
  ctx.fillStyle = '#d97706';
  ctx.fillRect(baseX + 2, baseY + 34, 8, 22);
  ctx.fillRect(baseX + 38, baseY + 34, 8, 22);

  // Diamond Pickaxe in Right Hand
  ctx.fillStyle = '#78350f';
  ctx.fillRect(baseX + 42, baseY + 24, 4, 32);
  ctx.fillStyle = '#22d3ee';
  ctx.fillRect(baseX + 34, baseY + 20, 20, 5);

  // Miner Head
  ctx.fillStyle = '#f59e0b';
  ctx.fillStyle = '#eab308'; // Skin tone pixel
  ctx.fillStyle = '#f3c69f';
  ctx.fillRect(baseX + 12, baseY + 12, 24, 20);

  // Eyes (Flash red in critical!)
  ctx.fillStyle = hazardLevel === 'CRITICAL' ? '#ef4444' : '#0f172a';
  ctx.fillRect(baseX + 26, baseY + 19, 4, 4);

  // Smart Safety Helmet (Yellow Hardhat + Glowing ESP32 Visor)
  ctx.fillStyle = '#eab308';
  ctx.fillRect(baseX + 10, baseY + 4, 28, 10);
  ctx.fillRect(baseX + 14, baseY, 20, 5);
  ctx.fillRect(baseX + 8, baseY + 12, 34, 3); // Brim

  // Glowing Smart Headlamp / Visor Unit
  ctx.fillStyle = '#1e293b';
  ctx.fillRect(baseX + 30, baseY + 5, 10, 7);
  ctx.fillStyle = visorHex;
  ctx.fillRect(baseX + 32, baseY + 6, 7, 5);

  // Sweat Drop (CAUTION) or Exclamation Alert Bubble (CRITICAL)
  if (hazardLevel === 'CAUTION') {
    ctx.fillStyle = '#38bdf8';
    const sweatY = (frameTick % 30) * 0.4;
    ctx.fillRect(baseX + 8, baseY + 16 + sweatY, 4, 6);
  } else if (hazardLevel === 'CRITICAL') {
    // Pixel Exclamation Bubble above helmet
    const pulseY = Math.sin(frameTick * 0.3) * 3;
    ctx.fillStyle = '#ef4444';
    ctx.fillRect(baseX + 16, baseY - 28 + pulseY, 16, 20);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(baseX + 22, baseY - 25 + pulseY, 4, 9);
    ctx.fillRect(baseX + 22, baseY - 14 + pulseY, 4, 4);
  }
}

function renderMineWorld() {
  frameTick++;
  const hazardLevel = state.fusion.level;

  mineCtx.clearRect(0, 0, mineWidth, mineHeight);

  const rows = worldGrid.length;
  const cols = worldGrid[0]?.length || 0;
  const floorRow = Math.floor(rows * 0.74);
  const ceilingRow = Math.floor(rows * 0.28);

  // 1. Draw Voxel Terrain
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      drawVoxelBlock(mineCtx, c * TILE, r * TILE, worldGrid[r][c], hazardLevel);
    }
  }

  // 2. Draw Wall-Mounted Torches along support pillars
  const torchY = (ceilingRow + 2) * TILE;
  for (let c = 0; c < cols; c += 9) {
    drawPixelTorch(mineCtx, c * TILE + TILE, torchY, hazardLevel);
  }

  // 3. Draw Moving Minecart
  const floorY = floorRow * TILE;
  minecartX += 1.1 * minecartDir;
  if (minecartX > mineWidth - 80) minecartDir = -1;
  if (minecartX < 30) minecartDir = 1;
  drawMinecart(mineCtx, minecartX, floorY, hazardLevel);

  // 4. Draw Animated Smart-Helmet Miner in Center-Bottom Shaft
  drawPixelMiner(mineCtx, mineWidth * 0.5, floorY, hazardLevel);

  // 5. Draw Atmospheric Gas Spores / Embers / Dust Particles
  for (let p of particles) {
    p.x += p.vx;
    p.y += p.vy;
    if (p.y < 0 || p.x < 0 || p.x > mineWidth) {
      Object.assign(p, spawnParticle(), { y: mineHeight });
    }

    if (hazardLevel === 'CRITICAL') {
      mineCtx.fillStyle = Math.random() > 0.4 ? 'rgba(168, 85, 247, 0.75)' : 'rgba(239, 68, 68, 0.8)';
    } else if (hazardLevel === 'CAUTION') {
      mineCtx.fillStyle = 'rgba(163, 230, 53, 0.7)'; // Toxic lime/yellow gas spores
    } else {
      mineCtx.fillStyle = 'rgba(251, 191, 36, 0.35)'; // Warm torch dust motes
    }
    mineCtx.fillRect(Math.floor(p.x), Math.floor(p.y), p.size, p.size);
  }

  // 6. Subtle Screen Tint Overlay during Critical Alert
  if (hazardLevel === 'CRITICAL' && Math.floor(frameTick / 15) % 2 === 0) {
    mineCtx.fillStyle = 'rgba(220, 38, 38, 0.12)';
    mineCtx.fillRect(0, 0, mineWidth, mineHeight);
  }

  if (!reducedMotion) requestAnimationFrame(renderMineWorld);
}

// =========================================================================
// 5. MINI PIXEL ECG & REDSTONE TREND CHART RENDERERS
// =========================================================================
const ecgCanvas = document.getElementById('ecg-canvas');
const ecgCtx = ecgCanvas.getContext('2d');
let ecgPhase = 0;
const ecgSamples = [];

function renderPixelEcg() {
  const w = ecgCanvas.parentElement.clientWidth;
  const h = ecgCanvas.parentElement.clientHeight;
  if (ecgCanvas.width !== w || ecgCanvas.height !== h) {
    ecgCanvas.width = w;
    ecgCanvas.height = h;
  }

  const hr = state.sensors.hr;
  if (hr == null) {
    ecgSamples.length = 0;
    ecgCtx.clearRect(0, 0, w, h);
    if (!reducedMotion) requestAnimationFrame(renderPixelEcg);
    return;
  }
  const bps = hr / 60;
  ecgPhase = (ecgPhase + bps * 0.018) % 1;

  let v = 0;
  if (ecgPhase > 0.15 && ecgPhase < 0.22) v = -0.2;
  else if (ecgPhase >= 0.28 && ecgPhase < 0.33) v = -0.9;
  else if (ecgPhase >= 0.33 && ecgPhase < 0.37) v = 0.35;
  else if (ecgPhase >= 0.52 && ecgPhase < 0.65) v = -0.25;

  ecgSamples.push(v);
  const maxCols = Math.floor(w / 4);
  while (ecgSamples.length > maxCols) ecgSamples.shift();

  ecgCtx.clearRect(0, 0, w, h);
  ecgCtx.fillStyle = state.sensors.hr >= 130 ? '#ef4444' : state.sensors.hr >= 110 ? '#facc15' : '#4ade80';

  for (let i = 0; i < ecgSamples.length; i++) {
    const px = i * 4;
    const py = Math.floor(h * 0.6 + ecgSamples[i] * (h * 0.45));
    ecgCtx.fillRect(px, py, 3, 3);
  }

  if (!reducedMotion) requestAnimationFrame(renderPixelEcg);
}

const trendCanvas = document.getElementById('pixel-trend-canvas');
const trendCtx = trendCanvas.getContext('2d');

function renderPixelTrendChart() {
  const w = trendCanvas.parentElement.clientWidth;
  const h = trendCanvas.parentElement.clientHeight;
  if (trendCanvas.width !== w || trendCanvas.height !== h) {
    trendCanvas.width = w;
    trendCanvas.height = h;
  }

  trendCtx.clearRect(0, 0, w, h);

  // Pixel grid lines
  trendCtx.fillStyle = 'rgba(255,255,255,0.06)';
  for (let y = 20; y < h; y += 28) {
    trendCtx.fillRect(0, y, w, 2);
  }

  const drawSeries = (arr, color, min = 0, max = 100) => {
    const stepX = w / Math.max(arr.length - 1, 1);
    const plot = (value) => Math.floor(h - 10 - Math.max(0, Math.min(1, (value - min) / (max - min))) * (h - 22));
    trendCtx.fillStyle = color;
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] == null) continue;
      const x = Math.floor(i * stepX);
      const y = plot(arr[i]);
      trendCtx.fillRect(x - 2, y - 2, 5, 5);
      if (i > 0 && arr[i - 1] != null) {
        const prevX = Math.floor((i - 1) * stepX);
        const prevY = plot(arr[i - 1]);
        const midX = Math.floor((prevX + x) / 2);
        trendCtx.fillRect(prevX, prevY, midX - prevX, 2);
        trendCtx.fillRect(midX, Math.min(prevY, y), 2, Math.abs(y - prevY) + 2);
        trendCtx.fillRect(midX, y, x - midX, 2);
      }
    }
  };

  drawSeries(state.history.gas, '#fbbf24');
  drawSeries(state.history.bio, '#fb7185');
  drawSeries(state.history.temp, '#38bdf8', -20, 60);
}

const tone = {
  neutral: 'bg-zinc-900 border-zinc-600 text-slate-300',
  normal: 'bg-emerald-950 border-emerald-500 text-emerald-300',
  warning: 'bg-amber-950 border-amber-500 text-amber-300',
  danger: 'bg-red-950 border-red-500 text-red-300',
};

function badge(id, label, color = 'neutral', large = false) {
  const spacing = large ? 'py-1.5 px-2 border-2 text-xs sm:text-sm mc-shadow' : 'px-2 py-0.5 border text-[9px]';
  byId(id).className = `${spacing} font-pixel ${tone[color]}`;
  setText(id, label);
}

function appendChatLog(label, message, color = 'text-slate-100') {
  const container = byId('mc-chat-log');
  const line = document.createElement('div');
  const timestamp = document.createElement('span');
  const tag = document.createElement('strong');
  timestamp.className = 'text-slate-500';
  timestamp.textContent = `[${new Date().toLocaleTimeString()}] `;
  tag.className = color;
  tag.textContent = `[${label}] `;
  line.append(timestamp, tag, document.createTextNode(message));
  container.append(line);
  while (container.children.length > 40) container.firstChild.remove();
  container.scrollTop = container.scrollHeight;
}

function setUptime(milliseconds) {
  if (milliseconds == null) {
    setText('hud-clock', 'UPTIME —');
    return;
  }
  const seconds = Math.floor(milliseconds / 1000);
  const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  setText('hud-clock', `UPTIME ${parts.map((part) => String(part).padStart(2, '0')).join(':')}`);
}

function configureGas(id, scale, warn, critical, unit) {
  const markers = byId(`bar-${id}`).parentElement.querySelectorAll('[data-gas-limit]');
  [warn, critical].forEach((limit, index) => {
    markers[index].style.left = `${limit / scale * 100}%`;
    markers[index].title = `${limit} ${unit}`;
    markers[index].hidden = false;
  });
  setText(`limits-${id}`, `WARN: ${warn} | CRIT: ${critical}`);
}

function updateGasCard(id, value, scale, warn, critical) {
  const bar = byId(`bar-${id}`);
  bar.style.width = value == null ? '0%' : `${Math.min(100, value / scale * 100)}%`;
  setText(`val-${id}`, value ?? '—');
  let label = 'NO READING';
  let color = 'neutral';
  let fill = 'bg-zinc-600';
  if (value != null) {
    if (value >= critical) {
      [label, color, fill] = ['CRITICAL', 'danger', 'bg-red-500'];
    } else if (value >= warn) {
      [label, color, fill] = ['WARNING', 'warning', 'bg-amber-400'];
    } else {
      [label, color, fill] = ['BELOW WARN', 'normal', 'bg-emerald-500'];
    }
  }
  badge(`badge-${id}`, label, color);
  bar.className = `mc-xp-fill h-full ${fill}`;
}

function renderSensors(sensors) {
  const { hr, spo2, temp, hum } = sensors;
  state.sensors = sensors;
  setText('val-hr', hr ?? '—');
  setText('val-spo2', spo2 ?? '—');
  setText('val-temp', temp == null ? '—' : temp.toFixed(1));
  setText('val-hum', hum == null ? '—' : Math.round(hum));
  renderPixelHearts(hr);
  renderPixelBubbles(spo2);
  if (reducedMotion) renderPixelEcg();
}

function renderFusion(level, score, label, reason, color) {
  state.fusion.level = level;
  byId('fusion-core-panel').classList.toggle('mc-critical-strobe', color === 'danger');
  byId('fusion-score').className = `font-pixel text-base sm:text-lg mt-1 mc-shadow ${tone[color].split(' ').at(-1)}`;
  badge('fusion-banner-badge', label, color, true);
  setText('fusion-score', score);
  setText('fusion-reason', reason);
  setText('visor-color-text', { SAFE: 'EMERALD', CAUTION: 'AMBER', CRITICAL: 'REDSTONE' }[level] || '—');
  if (reducedMotion) renderMineWorld();
}

const sceneLevel = { SAFE: 'SAFE', WARNING: 'CAUTION', DANGER: 'CRITICAL', CRITICAL: 'CRITICAL' };
const lastLive = { connection: null, packetId: null, sos: null, strapped: null, chart: null, lastLog: 0 };

function renderLive({ deviceId, lastReading, age, fresh, connected, chartReadings }) {
  const reported = lastReading?.level_name;
  const active = fresh ? lastReading : null;
  const offline = !fresh && (lastReading !== null || connected === false);
  const link = fresh ? 'ESP32 ONLINE' : offline ? 'ESP32 OFFLINE' : 'WAITING FOR HELMET';
  const manualAlert = lastReading?.sos === true || lastReading?.buzzer_pressed === true;
  const gasChannels = Object.entries(RAW_THRESHOLDS).map(([id, channel]) => {
    const { field, label, warn, critical } = channel;
    const limits = lastReading?.gas_limits?.[field];
    return {
      id, label, value: lastReading?.gas[field],
      warn: limits?.warn ?? warn,
      critical: limits?.danger ?? critical,
    };
  });
  const criticalGas = gasChannels
    .filter(({ value, critical }) => Number.isFinite(value) && value >= critical)
    .map(({ label }) => label);
  const dangerCauses = [];
  if (manualAlert) dangerCauses.push('Manual SOS active');
  if (criticalGas.length) dangerCauses.push(`Gas limit reached: ${criticalGas.join(', ')}`);
  if (lastReading?.threshold_danger === true) dangerCauses.push('Helmet sensor limit reached');
  if (lastReading?.fusion_danger === true) dangerCauses.push('Helmet fusion score reached the danger limit');
  const danger = dangerCauses.length > 0 || sceneLevel[reported] === 'CRITICAL';
  const level = danger && reported !== 'CRITICAL' ? 'DANGER' : reported;
  const severity = sceneLevel[level];
  const statusColor = danger ? 'danger' : !fresh || severity === 'CAUTION' ? 'warning' : 'normal';
  let banner = connected === false ? 'BASE STATION UNREACHABLE' : 'WAITING FOR HELMET';
  if (active) {
    banner = danger ? 'DANGER' : `HELMET: ${reported}`;
  } else if (lastReading) {
    banner = danger ? 'DANGER · TELEMETRY STALE' : 'TELEMETRY STALE';
  }
  let reason = 'Sensor readings will appear when the base station receives a helmet packet.';
  if (lastReading) {
    const details = dangerCauses.map((cause) => `${cause}.`);
    if (lastReading.reason) details.push(`Helmet report: ${lastReading.reason}`);
    const report = details.join(' ') || 'No reason sent by helmet.';
    reason = active ? report : `Last report: ${report}`;
  } else if (connected === false) {
    reason = 'Unable to read helmet telemetry from the base station.';
  }

  badge('link-status', link, fresh ? 'normal' : offline ? 'danger' : 'neutral');
  setText('node-label', `NODE: ${deviceId || '—'}`);
  setUptime(active?.uptime_ms);
  renderFusion(
    danger || fresh ? severity : null,
    level ? `${fresh ? '' : 'LAST: '}${level}` : '—',
    banner, reason, fresh || offline ? statusColor : 'neutral',
  );
  const manualAlertReported = lastReading?.sos != null || lastReading?.buzzer_pressed != null;
  setText('sub-gas', manualAlert ? 'ACTIVE' : manualAlertReported ? 'OFF' : '—');
  setText('sub-bio', lastReading?.strapped == null ? '—' : lastReading.strapped ? 'CLOSED' : 'OPEN');
  setText('sub-env', age == null ? '—' : `${Math.floor(age / 1000)}s`);
  setText('detail-heading', active || !lastReading ? 'HELMET TELEMETRY' : 'LAST KNOWN HELMET TELEMETRY');
  setText('miner-action-label', danger && !fresh ? 'LAST REPORT: DANGER' : link);
  setText('shaft-air-text', fresh ? 'LIVE' : '—');

  const hr = active?.vitals.hr_valid ? Math.round(active.vitals.bpm) : null;
  const spo2 = active?.vitals.spo2_valid ? Math.round(active.vitals.spo2) : null;
  renderSensors({ hr, spo2, temp: active?.env.temp, hum: active?.env.humidity });
  badge('badge-hr', hr == null ? 'NO SIGNAL' : 'READING');
  badge('badge-spo2', spo2 == null ? 'NO SIGNAL' : 'READING');
  setText('spo2-status-text', spo2 != null ? 'READING' : active?.vitals.finger === true ? 'MEASURING' : '—');
  const gas = { mq7: active?.gas.co, mq4: active?.gas.ch4, mq135: active?.gas.nh3 };
  for (const { id, warn, critical, value } of gasChannels) {
    configureGas(id, ADC_MAX, warn, critical, 'RAW ADC');
    updateGasCard(id, active ? value : null, ADC_MAX, warn, critical);
  }

  if (lastLive.connection !== fresh) {
    if (fresh) appendChatLog('LINK', 'Helmet data stream connected.', 'text-emerald-400');
    else if (lastLive.connection === true) appendChatLog('LINK', 'Helmet data stream lost.', 'text-red-400');
    lastLive.connection = fresh;
  }
  if (lastReading && lastReading.reading_id !== lastLive.packetId) {
    if (manualAlert && lastLive.sos !== true) {
      appendChatLog('SOS', fresh ? 'Helmet SOS is active.' : 'Last helmet report showed an active SOS.', 'text-red-400');
    }
    if (lastReading.strapped === false && lastLive.strapped !== false) {
      appendChatLog('STRAP', fresh ? 'Helmet strap is open.' : 'Last helmet report showed an open strap.', 'text-amber-300');
    } else if (lastReading.strapped === true && lastLive.strapped === false) {
      appendChatLog('STRAP', 'Helmet strap reported closed.', 'text-emerald-400');
    }
    if (level !== state.lastLevel) {
      appendChatLog('HELMET', `${level} · ${reason}`, danger ? 'text-red-400' : 'text-slate-100');
      state.lastLevel = level;
    }
    const now = Date.now();
    if (fresh && now - lastLive.lastLog >= 10000) {
      appendChatLog('PACKET', `CO ${gas.mq7 ?? '—'} · CH₄ ${gas.mq4 ?? '—'} · NH₃ ${gas.mq135 ?? '—'} (raw ADC) · HR ${hr ?? '—'} · SpO₂ ${spo2 ?? '—'}`);
      lastLive.lastLog = now;
    }
    lastLive.packetId = lastReading.reading_id;
    lastLive.sos = manualAlert;
    lastLive.strapped = lastReading.strapped;
  }

  if (chartReadings !== lastLive.chart) {
    state.history = { gas: [], bio: [], temp: [] };
    for (const packet of chartReadings) {
      const adc = [packet.gas.co, packet.gas.ch4, packet.gas.nh3].filter(Number.isFinite);
      state.history.gas.push(adc.length ? Math.max(...adc) / ADC_MAX * 100 : null);
      state.history.bio.push(packet.vitals.spo2_valid ? packet.vitals.spo2 : null);
      state.history.temp.push(packet.env.temp);
    }
    lastLive.chart = chartReadings;
    renderPixelTrendChart();
  }
}

const demoGas = {
  mq7: { scale: 150, warn: 35, critical: 100 },
  mq4: { scale: 6000, warn: 1000, critical: 5000 },
  mq135: { scale: 1000, warn: 400, critical: 750 },
};

function renderDemo() {
  computeFusion();
  const { level, score, reason, gasRisk, bioRisk, envRisk } = state.fusion;
  const color = level === 'CRITICAL' ? 'danger' : level === 'CAUTION' ? 'warning' : 'normal';
  renderFusion(level, `${score}%`, `DEMO: ${level}`, reason, color);
  setText('sub-gas', `${gasRisk}%`);
  setText('sub-bio', `${bioRisk}%`);
  setText('sub-env', `${envRisk}%`);
  setText('miner-action-label', `DEMO: ${level}`);
  setText('shaft-air-text', 'SIMULATED');
  if (level !== state.lastLevel) {
    appendChatLog('DEMO', `${level} · ${reason}`);
    state.lastLevel = level;
  }

  const sensors = state.sensors;
  renderSensors({ ...sensors, hr: Math.round(sensors.hr), spo2: Math.round(sensors.spo2) });
  // Keep the simulator's fractional readings for interpolation.
  state.sensors = sensors;
  badge('badge-hr', 'SIMULATED');
  badge('badge-spo2', 'SIMULATED');
  for (const [id, { scale, warn, critical }] of Object.entries(demoGas)) {
    updateGasCard(id, Math.round(sensors[id]), scale, warn, critical);
  }
}

function selectScenario(key) {
  const scenario = SCENARIOS[key];
  state.targets = { ...scenario.targets };
  document.querySelectorAll('[id^="slot-"]').forEach((slot) => {
    const selected = slot.dataset.scenario === key;
    slot.classList.toggle('mc-hotbar-active', selected);
    slot.setAttribute('aria-pressed', String(selected));
  });
  for (const [sensor, value] of Object.entries(state.targets)) {
    byId(`sld-${sensor}`).value = value;
    setText(`sld-val-${sensor}`, value);
  }
  appendChatLog('DEMO', scenario.chat.replace(/§[a-z0-9]/g, ''));
}

function demoTick() {
  const noise = { hr: 2.2, spo2: 0.5, mq7: 2.5, mq4: 55, mq135: 15, temp: 0.2, hum: 1 };
  const axes = { spo2: [80, 100], hum: [15, 100], mq7: [0, Infinity], mq4: [0, Infinity], mq135: [0, Infinity] };
  for (const [sensor, previous] of Object.entries(state.sensors)) {
    const variation = state.autoNoise ? (Math.random() - 0.5) * noise[sensor] : 0;
    const value = previous + (state.targets[sensor] - previous) * 0.4 + variation;
    const [min, max] = axes[sensor] || [-Infinity, Infinity];
    state.sensors[sensor] = Math.min(max, Math.max(min, value));
  }
  state.uptime++;
  setUptime(state.uptime * 1000);
  renderDemo();

  state.history.gas.push(state.fusion.gasRisk);
  state.history.bio.push(state.fusion.bioRisk);
  state.history.temp.push(state.sensors.temp);
  if (state.history.gas.length > 30) {
    Object.values(state.history).forEach((series) => series.shift());
  }
  renderPixelTrendChart();
}

function startDemo() {
  const liveParams = new URLSearchParams(params);
  liveParams.delete('mode');
  byId('mode-switch').href = liveParams.size ? `?${liveParams}` : '/';
  setText('mode-switch', 'RETURN TO LIVE');
  byId('demo-controls').hidden = false;
  badge('link-status', 'DEMO • SIMULATION ONLY', 'warning');
  setText('node-label', 'NODE: DEMO');
  setText('fusion-source', 'SIMULATION');
  setText('fusion-heading', 'DEMO THREAT INDEX');
  setText('detail-heading', 'DEMO FUSION WEIGHTS');
  setText('label-gas', 'GAS (45%)');
  setText('label-bio', 'VITALS (35%)');
  setText('label-env', 'CLIMATE (20%)');
  setText('trend-title', 'DEMO FUSION TRENDS (30 PKTS)');
  setText('trend-gas', '■ GAS RISK (%)');
  setText('trend-bio', '■ VITAL RISK (%)');
  document.querySelectorAll('.gas-unit').forEach((unit) => { unit.textContent = 'PPM'; });
  for (const [id, { scale, warn, critical }] of Object.entries(demoGas)) {
    configureGas(id, scale, warn, critical, 'PPM');
  }

  const drawer = byId('custom-slider-drawer');
  for (const button of document.querySelectorAll('[data-scenario]')) {
    button.addEventListener('click', () => selectScenario(button.dataset.scenario));
  }
  for (const button of document.querySelectorAll('[data-toggle-sliders]')) {
    button.addEventListener('click', () => { drawer.hidden = !drawer.hidden; });
  }
  for (const input of drawer.querySelectorAll('input[type="range"]')) {
    input.addEventListener('input', () => {
      const sensor = input.id.slice(4);
      state.targets[sensor] = Number(input.value);
      setText(`sld-val-${sensor}`, input.value);
    });
  }
  byId('btn-fluctuate').addEventListener('click', () => {
    state.autoNoise = !state.autoNoise;
    setText('label-fluctuate', state.autoNoise ? 'Noise: ON' : 'Noise: OFF');
  });
  window.addEventListener('keydown', (event) => {
    if (byId('json-modal').open || event.altKey || event.ctrlKey || event.metaKey) return;
    const scenario = ['safe', 'gas', 'heat', 'critical'][Number(event.key) - 1];
    if (scenario) selectScenario(scenario);
  });
  selectScenario('safe');
  demoTick();
  setInterval(demoTick, 1000);
}

const packetExample = JSON.stringify(HELMET_PACKET_EXAMPLE, null, 2);
setText('live-json-preview', packetExample);
byId('open-json').addEventListener('click', () => byId('json-modal').showModal());
byId('btn-copy-json').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(packetExample);
    setText('btn-copy-json', 'COPIED');
  } catch {
    const range = document.createRange();
    range.selectNodeContents(byId('live-json-preview'));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    setText('btn-copy-json', 'SELECTED');
  }
  setTimeout(() => setText('btn-copy-json', 'COPY EXAMPLE'), 1500);
});
byId('clear-log').addEventListener('click', () => byId('mc-chat-log').replaceChildren());
window.addEventListener('resize', () => {
  buildMineWorld();
  if (reducedMotion) renderMineWorld();
  renderPixelTrendChart();
});

buildMineWorld();
renderMineWorld();
renderPixelEcg();
renderPixelTrendChart();
if (demo) {
  startDemo();
} else {
  const demoParams = new URLSearchParams(params);
  demoParams.set('mode', 'demo');
  byId('mode-switch').href = `?${demoParams}`;
  watchHelmet(params.get('device'), renderLive);
}
