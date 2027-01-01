export const BAUD_OPTIONS = [
  9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600, 1000000, 1500000, 2000000, 3000000,
];

export const JOB_OUTPUT_MAX_CHARS = 200 * 1024;
export const CONN_HISTORY_KEY = 'bp_conn_history_v1';

export const state = {
  projects: [],
  activeProjectId: null,
  settings: {
    logDir: '',
    autoSaveLogs: true,
    maxBufferLines: 10000,
    showTimestamps: true,
    guardEnabled: true,
    customGuardPatterns: [],
    highlights: [],
  },
  sessions: new Map(), // id -> session object
  buffers: new Map(), // id -> array of entries
  cmdHistory: new Map(), // id -> string[]
  cmdHistIdx: new Map(), // id -> number
  paneFilters: new Map(), // id -> string
  paneTimestamps: new Map(), // id -> boolean
  paneDrafts: new Map(), // id -> string
  paneRawMode: new Map(), // id -> boolean
  paneRxMode: new Map(), // id -> 'text' | 'hex' | 'dump'
  paneRepeatOpen: new Map(), // id -> boolean
  highlightDraft: [],
  xtermMap: new Map(), // id -> { term, fitAddon, resizeObs, atLineStart, hexOffset }
  activeSessionId: null,
  sessionOrder: [],
  layout: 'tabs', // 'tabs' | 'split' | 'grid' | 'timeline'
  splitDir: localStorage.getItem('bp_split_dir') === 'vertical' ? 'vertical' : 'horizontal',
  splitRatio: Math.min(85, Math.max(15, Number(localStorage.getItem('bp_split_ratio')) || 50)),
  gridColRatio: Math.min(85, Math.max(15, Number(localStorage.getItem('bp_grid_col_ratio')) || 50)),
  gridRowRatio: Math.min(85, Math.max(15, Number(localStorage.getItem('bp_grid_row_ratio')) || 50)),
  prompts: [],
  guardApprovals: [],
  jobs: [],
  mcpActivity: [],
  mcpInfo: null,
  selectedFilePath: null,
  chat: {
    providers: null,
    activeThreadId: null,
    threads: [],
    pendingQuotes: [],
    expandedTools: new Set(),
    agyAuth: null,
  },
  lastDiag: null,
  lastSym: null,
  apiToken: localStorage.getItem('boardpilot_api_token') || '',
  timeline: {
    events: [],
    cores: [],
    level: 'all',
    q: '',
    correlation: null,
  },
  workflow: {
    current: null,
  },
  profiles: [],
  selectedProfileId: 'demo-mcu',
  testRuns: [],
  audit: [],
  securityDraftMode: 'supervised',
  securityDraftRegions: [],
  ws: null,
};

export const runtime = {
  utf8Encoder: new TextEncoder(),
  wsReconnectTimer: null,
  wsReconnectDelay: 1000,
  dirtyRxSessions: new Set(),
  rxFlushTimer: null,
  pendingTermWrites: new Map(),
  termWriteRaf: 0,
  pendingTimelineRows: [],
  timelineFlushRaf: 0,
  chatDeltaRaf: 0,
  chatDeltaAtBottom: true,
  chatDeltaMsgId: null,
  fitAllRaf: 0,
  mountedLayoutMode: null,
  compiledHighlightsCache: [],
  compiledHighlightsKey: null,
  compiledTimelineQ: '',
  compiledTimelineRe: null,
  lastTimelineSubscribed: null,
};

// Lightweight callback hooks so lower layers stay strictly acyclic (wired in main.js)
export const hooks = {
  renderSessions: () => {},
  openSerialModal: () => {},
  syncTimelineSubscription: () => {},
  saveProjectMacros: async () => {},
  sendToSession: () => {},
  addQuoteToChat: () => {},
  switchInspectorTab: () => {},
  openHighlightsModal: () => {},
  openTransferModal: () => {},
  renderPaneLog: () => {},
  renderWorkspace: () => {},
  renderMacros: () => {},
  refreshChatProviders: async () => {},
};
