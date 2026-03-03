require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');
const { chromium } = require('playwright');
const OpenAI = require('openai');
const crypto = require('crypto');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

const POLL_INTERVAL = 60000;
const MAX_CONCURRENT_PAGES = 1;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function processSingleObituary(browser, source) {
  const page = await browser.newPage();

  try {
    await page.goto(source.source_url, {
      waitUntil: 'domcontentloaded',
      timeout: 30000,
    });

    const html = await page.evaluate(() => {
      const el =
        document.querySelector('article') ||
        document.querySelector('.obituary') ||
        document.querySelector('.tribute') ||
        document.body;
      return el.innerText;
    });

    const response = await openai.responses.create({
      model: 'gpt-4o-mini',
      temperature: 0,
      response_format: { type: 'json_object' },
      input: [
        {
          role: 'system',
          content: `Extract obituary data and return JSON:
{
  "name": "...",
  "birth_date": "YYYY-MM-DD or null",
  "death_date": "YYYY-MM-DD or null",
  "obituary_text": "...",
  "photo_url": "absolute URL or null",
  "service_date": "... or null",
  "service_location": "... or null",
  "survivors": "... or null"
}`
        },
        { role: 'user', content: html }
      ]
    });

    const obit = JSON.parse(response.output_text);

    const contentHash = crypto
      .createHash('md5')
      .update(obit.obituary_text || '')
      .digest('hex');

    const { error } = await supabase
      .from('funeral_home_obituaries')
      .upsert(
        {
          funeral_home_id: source.funeral_home_id,
          location_id: source.location_id ?? null,
          name: obit.name,
          birth_date: obit.birth_date,
          death_date: obit.death_date,
          full_obituary_text: obit.obituary_text,
          photo_url: obit.photo_url || null,
          service_date: obit.service_date,
          service_location: obit.service_location,
          survivors_raw: obit.survivors,
          source_url: source.source_url,
          imported_at: new Date().toISOString(),
          is_active: true,
          import_source: 'mac_worker'
        },
        { onConflict: 'source_url' }
      );

    if (error) {
      await supabase
        .from('obituary_sources')
        .update({
          status: 'failed',
          error_message: error.message,
          last_error_at: new Date().toISOString()
        })
        .eq('id', source.id);
      return;
    }

    await supabase
      .from('obituary_sources')
      .update({
        status: 'completed',
        content_hash: contentHash,
        last_checked_at: new Date().toISOString()
      })
      .eq('id', source.id);

  } catch (err) {
    await supabase
      .from('obituary_sources')
      .update({
        status: 'failed',
        error_message: err.message,
        last_error_at: new Date().toISOString()
      })
      .eq('id', source.id);
  } finally {
    await page.close();
  }
}

async function pollQueue(browser) {
  const { data: queuedRows } = await supabase
    .from('obituary_sources')
    .select('*')
    .eq('status', 'queued')
    .limit(MAX_CONCURRENT_PAGES);

  if (!queuedRows || queuedRows.length === 0) return;

  for (const row of queuedRows) {
    await processSingleObituary(browser, row);
  }
}

(async () => {
  const browser = await chromium.launch({ headless: true });

  while (true) {
    await pollQueue(browser);
    await sleep(POLL_INTERVAL);
  }
})();
