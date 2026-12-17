import fs from 'node:fs';
import path from 'node:path';

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;

const channelName = process.argv[4];

if (!channelName) {
  throw new Error('Не указано имя канала! Запускайте так: node scripts/autopost.js <имя_папки>');
}

if (!GEMINI_API_KEY || !TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
  throw new Error('Проверьте секреты: GEMINI_API_KEY, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID');
}

const CHANNEL_DIR = path.join('channels', channelName);
const CONFIG_FILE = path.join(CHANNEL_DIR, 'config.json');
const HISTORY_FILE = path.join(CHANNEL_DIR, 'history.txt');
const TOPICS_FILE = path.join(CHANNEL_DIR, 'topics.txt');

if (!fs.existsSync(CONFIG_FILE)) {
  throw new Error(`Не найден файл конфигурации канала: ${CONFIG_FILE}`);
}

const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));

const MODELS = [
  process.env.GEMINI_MODEL,
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-3.8-flash',
  'gemini-4-hydrogen',
].filter(Boolean);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getNextTopic() {
  if (!fs.existsSync(TOPICS_FILE)) return null;

  const lines = fs
    .readFileSync(TOPICS_FILE, 'utf-8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) return null;

  const [currentTopic, ...remaining] = lines;
  fs.writeFileSync(TOPICS_FILE, remaining.join('\n') + (remaining.length ? '\n' : ''), 'utf-8');
  return currentTopic;
}

// Перебор моделей с повторными попытками при временной перегрузке (503 / 429)
async function generateWithFallback(prompt) {
  const maxRounds = 5; // До 5 полных кругов по всем моделям
  const errors = [];

  for (let round = 1; round <= maxRounds; round++) {
    console.log(`[${channelName}] Попытка (круг ${round} из ${maxRounds})...`);

    for (const model of MODELS) {
      console.log(`[${channelName}] Пробую модель: ${model}...`);

      const geminiUrl = [
        'https://',
        'generativelanguage.',
        'googleapis.com',
        `/v1beta/models/${model}:generateContent?key=`,
        GEMINI_API_KEY,
      ].join('');

      const response = await fetch(geminiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json' },
        }),
      });

      const data = await response.json();

      if (response.ok && data.candidates?.[0]?.content?.parts?.[0]?.text) {
        console.log(`[${channelName}] Успешный ответ от модели: ${model}`);
        return JSON.parse(data.candidates[0].content.parts[0].text);
      }

      const errorMessage = data.error?.message || JSON.stringify(data);
      console.warn(`[${channelName}] Модель ${model} недоступна (${response.status}): ${errorMessage}`);
      errors.push(`[Круг ${round}] ${model} (${response.status}): ${errorMessage}`);

      // Если сервер перегружен (503) или сработал лимит (429), ждем 10 секунд перед следующей моделью
      if (response.status === 503 || response.status === 429) {
        await sleep(10000);
      }
    }

    if (round < maxRounds) {
      console.log(`[${channelName}] Все модели заняты, жду 15 секунд перед следующим кругом...`);
      await sleep(15000);
    }
  }

  throw new Error(`Ни одна из моделей не сработала после ${maxRounds} попыток:\n${errors.slice(-5).join('\n')}`);
}

async function run() {
  const history = fs.existsSync(HISTORY_FILE)
    ? fs.readFileSync(HISTORY_FILE, 'utf-8').trim()
    : 'постов еще не было';

  const plannedTopic = getNextTopic();

  const topicPrompt = plannedTopic
    ? `Напиши пост строго на тему: "${plannedTopic}".`
    : `${config.auto_topic_instruction}\nНе повторяй эти уже опубликованные темы:\n${history}`;

  const prompt = `
${config.system_role}
${topicPrompt}

Правила стиля и оформления:
${config.style_rules}

Технические требования Telegram (обязательно):
1. Длина текста строго не больше 3800 символов.
2. Разбей текст на короткие абзацы с пустыми строками между ними.
3. Используй ТОЛЬКО базовые HTML-теги Telegram: <b>жирный</b>, <i>курсив</i>, <code>код</code>. Не используй Markdown (** или ##) и неподдерживаемые теги вроде <p>, <br>, <ul>.

Верни ответ строго в формате JSON без маркдаун-оберток:
{
  "topic_summary": "Краткое название темы в 4-6 слов для истории",
  "post_html": "Готовый текст поста с HTML-тегами"
}
`;

  const result = await generateWithFallback(prompt);

  const tgUrl = [
    'https://',
    'api.',
    'telegram.org',
    '/bot',
    TELEGRAM_BOT_TOKEN,
    '/sendMessage',
  ].join('');

  const tgResponse = await fetch(tgUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: TELEGRAM_CHAT_ID,
      text: result.post_html,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    }),
  });

  const tgData = await tgResponse.json();
  if (!tgData.ok) {
    throw new Error(`Ошибка Telegram API: ${tgData.description}`);
  }

  console.log(`[${channelName}] Пост успешно опубликован:`, result.topic_summary);

  const dateStr = new Date().toISOString().slice(0, 10);
  fs.appendFileSync(HISTORY_FILE, `${dateStr}: ${result.topic_summary}\n`, 'utf-8');
}

run();

