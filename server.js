import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.join(__dirname, 'public');
const indexHtml = path.join(publicDir, 'index.html');

const MODEL_NAME = 'gemini-helium';
const MAX_PROMPT_LEN = 2000;
const MAX_CONTEXT_LEN = 2500;

let cachedAiClient = null;
let cachedApiKey = null;

function getGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    const err = new Error('GEMINI_API_KEY is not configured');
    err.status = 503;
    err.userMessage = 'មិនទាន់បានកំណត់ GEMINI_API_KEY នៅលើម៉ាស៊ីនបម្រើទេ។ សូមពិនិត្យ Settings > Secrets។';
    throw err;
  }
  if (!cachedAiClient || cachedApiKey !== apiKey) {
    cachedAiClient = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    cachedApiKey = apiKey;
  }
  return cachedAiClient;
}

function cleanText(value, maxLen = MAX_PROMPT_LEN) {
  return String(value ?? '')
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, maxLen);
}

function isSafeHttpUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function extractSources(interaction) {
  const byUrl = new Map();
  for (const step of interaction?.steps ?? []) {
    if (step?.type !== 'model_output') continue;
    for (const block of step?.content ?? []) {
      if (block?.type !== 'text') continue;
      for (const ann of block?.annotations ?? []) {
        if (ann?.type === 'url_citation' && ann?.url && isSafeHttpUrl(ann.url)) {
          if (!byUrl.has(ann.url)) {
            byUrl.set(ann.url, {
              url: ann.url,
              title: typeof ann.title === 'string' && ann.title.trim() ? ann.title.trim() : ann.url,
            });
          }
        }
      }
    }
  }
  return Array.from(byUrl.values()).slice(0, 10);
}

function formatAiError(error) {
  if (error?.userMessage && error?.status) {
    return { status: error.status, message: error.userMessage };
  }
  const msg = String(error?.message || error || '');
  const code = error?.status || error?.code;

  if (code === 401 || code === 403 || /API_KEY_INVALID|PERMISSION_DENIED/i.test(msg)) {
    return {
      status: 403,
      message: 'API key មិនត្រឹមត្រូវ ឬគ្មានសិទ្ធិប្រើ Gemini API។ សូមពិនិត្យ Settings > Secrets។',
    };
  }
  if (code === 429 || /RESOURCE_EXHAUSTED|quota/i.test(msg)) {
    return {
      status: 429,
      message: 'កូតា Gemini API អស់បណ្តោះអាសន្ន។ សូមព្យាយាមម្តងទៀតពេលក្រោយ ឬពិនិត្យគម្រោងនៅ Settings > Secrets។',
    };
  }
  if (code === 404 || /NOT_FOUND/i.test(msg)) {
    return {
      status: 404,
      message: 'រកមិនឃើញម៉ូដែល AI ដែលបានស្នើសុំទេ។',
    };
  }
  return {
    status: 502,
    message: `មិនអាចទាក់ទង AI បានទេ៖ ${msg.slice(0, 180) || 'កំហុសមិនស្គាល់'}`,
  };
}

function buildSchoolContextText(rawContext) {
  if (!rawContext || typeof rawContext !== 'object') return '';
  const labels = {
    district: 'ស្រុក/ក្រុង',
    schoolName: 'ឈ្មោះសាលា',
    schoolCode: 'លេខកូដសាលា',
    phone: 'ទូរស័ព្ទ',
    province: 'ខេត្ត',
    village: 'ភូមិ',
    commune: 'ឃុំ',
    openYear: 'ឆ្នាំបើកដំណើរការ',
  };
  const lines = [];
  for (const [key, label] of Object.entries(labels)) {
    const val = cleanText(rawContext[key], 160);
    if (val) lines.push(`- ${label}: ${val}`);
  }
  return lines.join('\n');
}

const SYSTEM_BASE = [
  'អ្នកជាជំនួយការជំនាញផែនការអប់រំនៅកម្ពុជា សម្រាប់រៀបចំ «ផែនការប្រតិបត្តិប្រចាំឆ្នាំ ២០២៧» (AOP 2027) នៃសាលាបឋមសិក្សា ក្រោមក្រសួងអប់រំ យុវជន និងកីឡា (MoEYS)។',
  'សូមឆ្លើយជាភាសាខ្មែរផ្លូវការ ច្បាស់លាស់ សង្ខេប និងងាយយកទៅប្រើក្នុងឯកសារផ្លូវការ។',
  'កុំបញ្ចូលកូដ HTML ឬ Markdown ស្មុគស្មាញ។ ប្រើតែអត្ថបទធម្មតា និងចំណុច "- " នៅពេលរាយបញ្ជី។',
].join('\n');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));

app.post('/api/ai/research', async (req, res) => {
  const query = cleanText(req.body?.query, MAX_PROMPT_LEN);
  if (!query) {
    return res.status(400).json({ error: 'សូមបញ្ចូលពាក្យគន្លឹះ ឬសំណួរសម្រាប់ស្វែងរក។' });
  }

  try {
    const ai = getGeminiClient();
    const schoolContext = buildSchoolContextText(req.body?.schoolContext);
    const inputParts = [
      `សូមស្វែងរកព័ត៌មានថ្មីៗ និងឯកសារយោងគួរឱ្យទុកចិត្ត (ពិសេសពី MoEYS កម្ពុជា និងស្តង់ដាសាលារៀនគំរូ) ទាក់ទងនឹង៖ ${query}`,
    ];
    if (schoolContext) {
      inputParts.push(`បរិបទសាលា៖\n${schoolContext}`);
    }
    inputParts.push('សូមសង្ខេបជាចំណុចសំខាន់ៗ ៣ ទៅ ៦ ចំណុច ដែលអាចយកទៅប្រើក្នុងផែនការប្រតិបត្តិប្រចាំឆ្នាំ ២០២៧ បានភ្លាមៗ។');

    const interaction = await ai.interactions.create({
      model: MODEL_NAME,
      system_instruction: SYSTEM_BASE,
      input: inputParts.join('\n\n'),
      tools: [{ type: 'google_search' }],
      store: false,
    });

    const text = (interaction.output_text ?? '').trim();
    const sources = extractSources(interaction);
    if (!text) {
      return res.status(502).json({ error: 'AI មិនបានបញ្ជូនលទ្ធផលត្រឡប់មកវិញទេ។ សូមសាកល្បងម្តងទៀត។' });
    }
    return res.json({ text, sources });
  } catch (error) {
    console.error('[AI Research Error]', error?.message || error);
    const formatted = formatAiError(error);
    return res.status(formatted.status).json({ error: formatted.message });
  }
});

app.post('/api/ai/draft', async (req, res) => {
  const section = cleanText(req.body?.section, 40) || 'custom';
  const instruction = cleanText(req.body?.instruction, MAX_PROMPT_LEN);
  const researchNotes = cleanText(req.body?.researchNotes, MAX_CONTEXT_LEN);
  const useSearch = Boolean(req.body?.useSearch);
  const schoolContext = buildSchoolContextText(req.body?.schoolContext);

  const allowedSections = new Set(['intro', 'status', 'challenges', 'fill_kpi', 'activities', 'custom']);
  if (!allowedSections.has(section)) {
    return res.status(400).json({ error: 'ផ្នែកដែលបានជ្រើសមិនត្រឹមត្រូវទេ។' });
  }

  try {
    const ai = getGeminiClient();

    if (section === 'fill_kpi') {
      const kpiRows = Array.isArray(req.body?.kpiRows) ? req.body.kpiRows.slice(0, 80) : [];
      const sanitizedRows = kpiRows
        .map((r) => ({
          rowIndex: Number.isInteger(r?.rowIndex) ? r.rowIndex : -1,
          no: cleanText(r?.no, 16),
          label: cleanText(r?.label, 220),
        }))
        .filter((r) => r.rowIndex >= 0 && r.label);

      if (sanitizedRows.length === 0) {
        return res.status(400).json({ error: 'រកមិនឃើញបញ្ជីសូចនាករ KPI សម្រាប់ស្នើតម្លៃទេ។' });
      }

      const rowList = sanitizedRows.map((r) => `[rowIndex=${r.rowIndex}] ${r.no} ${r.label}`).join('\n');
      const prompt = [
        'សូមស្នើឯកតា (unit) និងចំណុចដៅឆ្នាំសិក្សា ២០២៦-២០២៧ (target) សមស្របតាមស្តង់ដាសាលារៀនគំរូកម្ពុជា សម្រាប់សូចនាករ KPI ខាងក្រោម។',
        'សូមប្រើតម្លៃខ្លីៗច្បាស់លាស់ (ឧទាហរណ៍ unit: "%" ឬ "ដង" ឬ "សៀវភៅ" ឬ "មាន/គ្មាន", target: "95%" ឬ "4" ឬ "មាន") ជាលេខអារ៉ាប់ ឬអក្សរខ្មែរខ្លី។',
        schoolContext ? `បរិបទសាលា៖\n${schoolContext}` : '',
        instruction ? `សេចក្តីណែនាំបន្ថែម៖ ${instruction}` : '',
        researchNotes ? `ព័ត៌មានយោង៖\n${researchNotes}` : '',
        `បញ្ជីសូចនាករ៖\n${rowList}`,
      ].filter(Boolean).join('\n\n');

      const interaction = await ai.interactions.create({
        model: MODEL_NAME,
        system_instruction: SYSTEM_BASE,
        input: prompt,
        store: false,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                rowIndex: { type: 'integer', description: 'Exact rowIndex from the input list.' },
                unit: { type: 'string', description: 'Short measurement unit such as %, ដង, សៀវភៅ, ថ្ងៃ, មាន/គ្មាន.' },
                target: { type: 'string', description: 'Short realistic target value for 2026-2027.' },
              },
              required: ['rowIndex', 'unit', 'target'],
            },
          },
        },
      });

      const rawJson = (interaction.output_text ?? '[]').trim();
      let parsed;
      try {
        parsed = JSON.parse(rawJson);
      } catch {
        return res.status(502).json({ error: 'ទម្រង់ទិន្នន័យ KPI ពី AI មិនត្រឹមត្រូវទេ។ សូមសាកល្បងម្តងទៀត។' });
      }
      const validIds = new Set(sanitizedRows.map((r) => r.rowIndex));
      const suggestions = Array.isArray(parsed)
        ? parsed
            .filter((item) => Number.isInteger(item?.rowIndex) && validIds.has(item.rowIndex))
            .map((item) => ({
              rowIndex: item.rowIndex,
              unit: cleanText(item.unit, 40),
              target: cleanText(item.target, 60),
            }))
        : [];
      return res.json({ suggestions });
    }

    const sectionPrompts = {
      intro: 'សូមសរសេរកថាខណ្ឌ «១. សេចក្តីផ្តើម» បន្ថែម ១ ទៅ ២ កថាខណ្ឌខ្លីៗ រៀបរាប់ពីចក្ខុវិស័យ ការតាំងចិត្ត និងទិសដៅលើកកម្ពស់គុណភាពអប់រំរបស់សាលាក្នុងឆ្នាំសិក្សា ២០២៦-២០២៧។',
      status: 'សូមសរសេរចំណុច «២.១ ស្ថានភាពបច្ចុប្បន្ន» បន្ថែម ៤ ទៅ ៦ ចំណុចខ្លីៗ (ផ្តើមដោយ "- ") អំពីចំណុចខ្លាំង និងសមិទ្ធផលជាក់ស្តែងរបស់សាលា។',
      challenges: 'សូមសរសេរចំណុច «២.២ បញ្ហាប្រឈម» បន្ថែម ៤ ទៅ ៦ ចំណុចខ្លីៗ (ផ្តើមដោយ "- ") ដែលជាក់ស្តែង និងចំគោលដៅសម្រាប់សាលាបឋមសិក្សានៅកម្ពុជា។',
      activities: [
        'សូមសរសេរសេចក្តីព្រាង «៥. សកម្មភាពអនុវត្ត» ប្រចាំឆ្នាំ ២០២៧ សម្រាប់ស្តង់ដាទាំង ៥ នៃសាលារៀនគំរូ៖',
        '1) លទ្ធផលសិក្សារបស់សិស្ស, 2) ការបង្រៀន និងរៀន, 3) ការចូលរួមរបស់សហគមន៍, 4) អភិបាលកិច្ចសាលារៀន, 5) គណនេយ្យភាពរបស់សាលារៀន។',
        'ក្នុងស្តង់ដានីមួយៗ សូមដាក់ ២ សកម្មភាពអាទិភាព ដោយបញ្ជាក់ខ្លីៗ៖ សកម្មភាព | លទ្ធផលរំពឹងទុក | អ្នកទទួលខុសត្រូវ | ពេលវេលា | ប្រភពថវិកា។',
      ].join('\n'),
      custom: 'សូមជួយសរសេរ និងណែនាំខ្លឹមសារសម្រាប់ផែនការប្រតិបត្តិប្រចាំឆ្នាំ ២០២៧ តាមសំណើរបស់អ្នកប្រើប្រាស់។',
    };

    if (section === 'custom' && !instruction) {
      return res.status(400).json({ error: 'សូមបញ្ចូលសេចក្តីណែនាំសម្រាប់ឱ្យ AI សរសេរ។' });
    }

    const prompt = [
      sectionPrompts[section],
      schoolContext ? `បរិបទសាលា៖\n${schoolContext}` : '',
      researchNotes ? `ព័ត៌មានស្រាវជ្រាវយោង៖\n${researchNotes}` : '',
      instruction ? `សំណើ/សេចក្តីណែនាំបន្ថែម៖\n${instruction}` : '',
    ].filter(Boolean).join('\n\n');

    const interactionParams = {
      model: MODEL_NAME,
      system_instruction: SYSTEM_BASE,
      input: prompt,
      store: false,
    };
    if (useSearch) {
      interactionParams.tools = [{ type: 'google_search' }];
    }

    const interaction = await ai.interactions.create(interactionParams);
    const text = (interaction.output_text ?? '').trim();
    const sources = useSearch ? extractSources(interaction) : [];
    if (!text) {
      return res.status(502).json({ error: 'AI មិនបានបញ្ជូនខ្លឹមសារត្រឡប់មកវិញទេ។ សូមសាកល្បងម្តងទៀត។' });
    }
    return res.json({ text, sources });
  } catch (error) {
    console.error('[AI Draft Error]', error?.message || error);
    const formatted = formatAiError(error);
    return res.status(formatted.status).json({ error: formatted.message });
  }
});

app.use(express.static(publicDir, { index: 'index.html' }));

app.get('/AOP-2027', (_req, res) => {
  res.type('html').sendFile(indexHtml);
});

app.use((req, res) => {
  if (req.method === 'GET' || req.method === 'HEAD') {
    return res.type('html').sendFile(indexHtml);
  }
  return res.status(404).end();
});

const port = Number(process.env.PORT) || 3000;
app.listen(port, '0.0.0.0', () => {
  console.log(`AOP 2027 listening on http://0.0.0.0:${port}`);
});
