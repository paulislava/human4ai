import 'dotenv/config';

/** Порядок решателей по умолчанию: от самого дешёвого к самому дорогому. */
export const DEFAULT_SOLVER_ORDER = ['gigachat', 'claude', 'human'] as const;

export const config = {
  port: Number(process.env.PORT ?? 3200),

  /** Файл SQLite: задачи переживают рестарт службы. */
  databasePath: process.env.DATABASE_PATH ?? './data/human4ai.sqlite',

  /** Токены клиентов: «token:имя,token:имя». Имя видно в логах — понятно, кто спрашивает. */
  clientTokens: parseClientTokens(process.env.CLIENT_TOKENS ?? ''),

  gigachat: {
    /**
     * OpenAI-совместимый прокси к GigaChat (gpt2giga-proxy). Эндпоинты у него
     * без префикса `/v1` — на `/v1/...` он отвечает 307.
     */
    baseUrl: process.env.GPT2GIGA_BASE_URL ?? '',
    /** На корпоративном scope нет 3-Ultra: старшая доступная — 2-Max. */
    model: process.env.GIGACHAT_MODEL ?? 'GigaChat-2-Max',
    apiKey: process.env.GPT2GIGA_API_KEY ?? '',
  },

  claude: {
    /**
     * Ходим через локальный `claude` CLI, а не по API: он уже авторизован,
     * и отдельный ключ держать не нужно. Пустое значение выключает ступень.
     */
    cliPath: process.env.CLAUDE_CLI_PATH ?? '',
    model: process.env.ANTHROPIC_MODEL ?? 'claude-opus-5',
    /** CLI поднимает агента, поэтому ему нужно больше времени, чем HTTP-вызову. */
    timeoutMs: Number(process.env.CLAUDE_TIMEOUT_MS ?? 90_000),
    /**
     * Токен авторизации CLI (`claude setup-token`) — только для локального
     * запуска. Без него CLI отвечает «Not logged in», поэтому ступень считается
     * недоступной и каскад её пропускает, а не тратит на неё таймаут.
     */
    oauthToken: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? '',
    /**
     * Шим на хосте: служба живёт в контейнере, а CLI авторизован на хосте —
     * туда и ходим, вместо того чтобы тащить авторизацию внутрь образа.
     * Пусто -> запускаем CLI сами (локальная разработка).
     */
    shimUrl: process.env.CLAUDE_SHIM_URL ?? '',
    shimToken: process.env.CLAUDE_SHIM_TOKEN ?? '',
  },

  ocr: {
    apiKey: process.env.OPENAI_API_KEY?.trim() ?? '',
    model: process.env.OPENAI_MODEL?.trim() ?? '',
    timeoutMs: parseOcrTimeout(process.env.OPENAI_OCR_TIMEOUT_MS),
  },

  telegram: {
    /** Отдельный бот только под капчи, чтобы не смешивать с существующими. */
    botToken: process.env.TELEGRAM_CAPTCHA_BOT_TOKEN ?? '',
    chatId: process.env.TELEGRAM_CHAT_ID ?? '',
    /**
     * Прокси к Bot API: в RU-сегменте api.telegram.org закрыт, и без прокси
     * служба просто не увидит ни ответов, ни возможности спросить.
     * Формат http://user:pass@host:port. Пусто -> ходим напрямую.
     */
    proxy: parseProxy(process.env.TELEGRAM_PROXY ?? ''),
  },

  /** Сколько ждать ответа человека, если клиент не указал свой таймаут. */
  defaultTimeoutMs: Number(process.env.DEFAULT_TIMEOUT_MS ?? 10 * 60 * 1000),

  /**
   * Голосовой канал: вопрос произносит Яндекс-Станция, ответ приходит из навыка
   * Алисы «Мой код». Колонки живут только в домашней локальной сети, поэтому
   * служба ходит к ним через `lan-proxy` на домашнем ПК.
   */
  voice: {
    /** Секрет в пути вебхука Диалогов: /alice/<secret>. Пусто -> канал выключен. */
    aliceSecret: process.env.VOICE_ALICE_SECRET ?? '',
    /** Кому разрешён навык: user_id аккаунта и/или application_id устройства. */
    allowedUsers: (process.env.VOICE_ALICE_ALLOWED_USERS ?? '')
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean),
    /** OAuth-токен Яндекса со скоупом quasar (тот же, что у проекта assistant). */
    yandexToken: process.env.VOICE_YANDEX_TOKEN ?? '',
    /** Колонка по умолчанию: номер, имя или device_id. */
    station: process.env.VOICE_STATION ?? '',
    /** Имя получателя голосовых вопросов. */
    recipientName: process.env.VOICE_RECIPIENT_NAME ?? 'Павел',
    /** Имя агента во фразе «Ответь …» внутри уже открытого навыка. */
    agentAddressForm: process.env.VOICE_AGENT_ADDRESS_FORM?.trim() || process.env.VOICE_AGENT_NAME?.trim() || '',
    /** Подписи колонок: «device_id:имя, device_id:имя». */
    stationNames: process.env.VOICE_STATION_NAMES ?? '',
    /** Названия комнат по device_id. */
    stationRooms: process.env.VOICE_STATION_ROOMS ?? '',
    /** Статический список станций: «device_id:host:port:platform:имя, …». */
    stations: process.env.VOICE_STATIONS ?? '',
    /** Прокси в домашнюю локалку: http://user:pass@host:port. */
    proxy: parseProxy(process.env.VOICE_PC_PROXY ?? ''),
    /**
     * Сколько голосовой вопрос ждёт ответа, если клиент не задал свой таймаут.
     * Сутки, а не 10 минут как в Telegram: Павел может подойти к колонке когда
     * угодно, а сессия всё это время дожимает ответ через wait_answer.
     */
    ttlMs: Number(process.env.VOICE_TTL_MS ?? 24 * 60 * 60 * 1000),
    /**
     * Голосовые вопросы и уведомления дублировать в Telegram. По умолчанию да: колонку легко
     * не услышать, а телефон обычно рядом — отвечает тот канал, который быстрее.
     */
    alsoTelegram: (process.env.VOICE_ALSO_TELEGRAM ?? '1') !== '0',
  },

  /** MCP-эндпоинт /mcp для сессий Claude Code. Пусто -> выключен. */
  mcp: {
    token: process.env.MCP_TOKEN ?? '',
    /** Максимум ожидания ответа в одном вызове инструмента. */
    maxWaitMs: Number(process.env.MCP_MAX_WAIT_MS ?? 120_000),
    /**
     * Сколько живёт одноразовая ссылка на секрет. Полчаса: сессии хватает, чтобы
     * забрать значение, а валяться ей на сервере дольше незачем.
     */
    secretLinkTtlMs: Number(process.env.SECRET_LINK_TTL_MS ?? 30 * 60 * 1000),
  },

  /** GitLab CI: webhook будит ожидание, API polling служит независимым fallback. */
  gitlab: {
    /** Корень инстанса, например https://gitlab.example. */
    baseUrl: (process.env.GITLAB_BASE_URL ?? '').replace(/\/+$/, ''),
    /** Достаточно project access token / PAT со scope read_api. */
    apiToken: process.env.GITLAB_API_TOKEN ?? '',
    /** Секрет заголовка X-Gitlab-Token для /api/gitlab/webhook. */
    webhookToken: process.env.GITLAB_WEBHOOK_TOKEN ?? '',
    /** Частота опроса остаётся внутри human4ai и не расходует ходы модели. */
    pollIntervalMs: Number(process.env.GITLAB_POLL_INTERVAL_MS ?? 5_000),
  },

  github: {
    baseUrl: process.env.GITHUB_CI_BASE_URL ?? '',
    apiToken: process.env.GITHUB_CI_API_TOKEN ?? '',
    pollIntervalMs: Number(process.env.GITHUB_CI_POLL_INTERVAL_MS ?? 12_000),
  },

  /** Исходящие локальные клиенты: «token:client-id,token:client-id». */
  bridge: {
    tokens: parseClientTokens(process.env.VOICE_BRIDGE_ENABLED === 'false' ? '' : process.env.VOICE_CLIENT_TOKENS ?? ''),
  },

  /**
   * Публичный адрес службы — из него собираются ссылки на секреты. Пусто ->
   * ссылка будет относительной, и сессия подставит адрес сама.
   */
  publicUrl: (process.env.PUBLIC_URL ?? '').replace(/\/+$/, ''),
};

function parseOcrTimeout(raw: string | undefined): number {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1 && value <= 120_000 ? value : 30_000;
}

export interface ProxyConfig {
  url: string;
  protocol: 'http' | 'https';
  host: string;
  port: number;
  /** Готовый заголовок Basic — прокси требует его и в CONNECT, и в GET. */
  authHeader: string | null;
  /** origin без креденшелов — для обычных GET к самому прокси. */
  origin: string;
}

function parseProxy(raw: string): ProxyConfig {
  if (!raw.trim()) {
    return { url: '', protocol: 'http', host: '', port: 0, authHeader: null, origin: '' };
  }

  const parsed = new URL(raw);
  const protocol = parsed.protocol === 'https:' ? 'https' : 'http';
  // URL normalizes an explicit HTTP :80 to an empty port.
  const explicitHttp80 = /^http:\/\/[^/?#]+:0*80(?:[/?#]|$)/i.test(raw.trim());
  const defaultPort = protocol === 'https' ? 443 : 3128;
  const port = Number(parsed.port) || (explicitHttp80 ? 80 : defaultPort);
  const authHeader = parsed.username
    ? `Basic ${Buffer.from(
        `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`,
      ).toString('base64')}`
    : null;

  return {
    url: raw,
    protocol,
    host: parsed.hostname,
    port,
    authHeader,
    origin: `${protocol}://${parsed.hostname}:${port}`,
  };
}

function parseClientTokens(raw: string): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const pair of raw.split(',')) {
    const [token, name] = pair.split(':');
    if (token?.trim()) {
      tokens.set(token.trim(), name?.trim() || 'unknown');
    }
  }
  return tokens;
}
