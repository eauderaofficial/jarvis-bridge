/**
 * Jarvis Bridge Service — Node.js
 * 
 * This service bridges WordPress (PHP) with the z.ai API.
 * It runs as a local Express server that the Jarvis WordPress plugin calls.
 * 
 * Uses:
 *   - z-ai-web-dev-sdk (GLM 5.1) for AI chat completions
 *   - z-ai-web-dev-sdk web_search for SERP research & alias lookup
 * 
 * Endpoints:
 *   POST /extract-entities   — Extract entities from product data
 *   POST /check-alias        — Check if entity name is alias of existing entity
 *   POST /keyword-research   — Research primary + related keywords
 *   POST /serp-research      — Research SERP for content headings
 *   POST /generate-content   — Generate SEO content following Teacher Notes
 *   GET  /health             — Health check
 */

import express from 'express';
import ZAI from 'z-ai-web-dev-sdk';
import cors from 'cors';

const app = express();
const PORT = process.env.PORT || 3100;

app.use(cors());
app.use(express.json({ limit: '10mb' }));

// Initialize z.ai SDK
let zai = null;

async function initZAI() {
  try {
    zai = await ZAI.create();
    console.log('[Jarvis Bridge] z.ai SDK initialized successfully');
  } catch (error) {
    console.error('[Jarvis Bridge] Failed to initialize z.ai SDK:', error.message);
    process.exit(1);
  }
}

// ============================================================
// HELPER: Call z.ai Chat
// ============================================================
async function aiChat(systemPrompt, userMessage, temperature = 0.7) {
  if (!zai) throw new Error('z.ai SDK not initialized');

  const completion = await zai.chat.completions.create({
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMessage },
    ],
    temperature,
  });

  return completion.choices[0]?.message?.content || '';
}

// ============================================================
// HELPER: Web Search via z.ai
// ============================================================
async function webSearch(query, num = 10) {
  if (!zai) throw new Error('z.ai SDK not initialized');

  const results = await zai.functions.invoke('web_search', { query, num });
  return results;
}

// ============================================================
// HELPER: Parse JSON from AI response
// ============================================================
function parseJSON(text) {
  // Try to extract JSON from markdown code blocks or raw text
  const jsonMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/) || [null, text];
  try {
    return JSON.parse(jsonMatch[1].trim());
  } catch {
    // Try the whole text
    try {
      return JSON.parse(text.trim());
    } catch {
      return null;
    }
  }
}

// ============================================================
// ENDPOINT: Health Check
// ============================================================
app.get('/health', (req, res) => {
  res.json({ status: 'ok', sdk: zai ? 'initialized' : 'not initialized' });
});

// ============================================================
// ENDPOINT: Extract Entities from Product
// ============================================================
app.post('/extract-entities', async (req, res) => {
  try {
    const { product } = req.body;

    const systemPrompt = `You are Jarvis, an entity extraction system for a beauty e-commerce store called EauDera. Your job is to extract structured entities from product data.

Extract these entity types:
1. **brand** — The brand name (e.g., "Dior", "La Mer", "Drunk Elephant")
2. **concern** — Skin/body concerns this product addresses (e.g., "Acne", "Anti-Aging", "Dryness")
3. **fragrance_family** — Fragrance family if applicable (e.g., "Floral", "Woody", "Oriental", "Fresh")
4. **clean_beauty** — Clean beauty certifications/standards (e.g., "Cruelty-Free", "Vegan", "Paraben-Free", "Sulfate-Free")
5. **ingredient** — Key active ingredients (e.g., "Hyaluronic Acid", "Retinol", "Niacinamide")

For each ingredient, also provide:
- category (e.g., "Humectant", "Exfoliant", "Antioxidant")
- safety_rating: "safe", "moderate", or "caution"
- product_types: array of product categories this ingredient is used in

Return ONLY valid JSON in this exact format:
{
  "brand": [{"name": "Brand Name"}],
  "concern": [{"name": "Concern Name"}],
  "fragrance_family": [{"name": "Family Name"}],
  "clean_beauty": [{"name": "Standard Name"}],
  "ingredient": [{"name": "Ingredient Name", "category": "Type", "safety_rating": "safe", "product_types": ["Serums", "Moisturizers"]}]
}

If an entity type doesn't apply, return an empty array for it.`;

    const userMessage = `Extract entities from this product:
Title: ${product.title}
Description: ${product.description}
Short Description: ${product.short_desc}
Categories: ${(product.categories || []).join(', ')}
Tags: ${(product.tags || []).join(', ')}
Attributes: ${JSON.stringify(product.attributes || {})}
SKU: ${product.sku || 'N/A'}`;

    const response = await aiChat(systemPrompt, userMessage, 0.3);
    const entities = parseJSON(response);

    if (!entities) {
      return res.json({ entities: { brand: [], concern: [], fragrance_family: [], clean_beauty: [], ingredient: [] } });
    }

    res.json({ entities });
  } catch (error) {
    console.error('[extract-entities] Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ============================================================
// ENDPOINT: Check Alias / Synonym
// ============================================================
app.post('/check-alias', async (req, res) => {
  try {
    const { entity_name, entity_type, existing_list } = req.body;

    // Step 1: Search Google for aliases
    const searchResults = await webSearch(`"${entity_name}" ${entity_type} beauty alias synonym also known as`, 5);
    const searchContext = (searchResults || []).map(r => r.snippet || '').join(' ').substring(0, 2000);

    // Step 2: Ask AI to determine if it's an alias of an existing entity
    const systemPrompt = `You are an entity deduplication system for a beauty e-commerce store. Your job is to determine if an entity name is an alias, synonym, or alternate name of an entity already in the database.

Examples:
- "Christian Dior" is the same as "Dior"
- "Vitamin C" is the same as "L-Ascorbic Acid" 
- "Hyaluronic Acid" is the same as "Sodium Hyaluronate"
- "AHA" is the same as "Alpha Hydroxy Acids"

Use the Google search context provided to help determine aliases.

Return ONLY valid JSON:
{
  "is_alias": true/false,
  "match": "The existing entity name it matches" or null,
  "confidence": 0.0-1.0,
  "reason": "Brief explanation"
}`;

    const userMessage = `Entity to check: "${entity_name}" (type: ${entity_type})

Existing entities in database:
${existing_list.join('\n')}

Google search context:
${searchContext}

Is "${entity_name}" an alias/synonym of any existing entity?`;

    const response = await aiChat(systemPrompt, userMessage, 0.2);
    const result = parseJSON(response);

    res.json(result || { is_alias: false, match: null, confidence: 0, reason: 'Could not determine' });
  } catch (error) {
    console.error('[check-alias] Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ============================================================
// ENDPOINT: Keyword Research
// ============================================================
app.post('/keyword-research', async (req, res) => {
  try {
    const { entity_name, entity_type } = req.body;

    // Search Google for keyword insights
    const searchResults = await webSearch(`${entity_name} ${entity_type} beauty`, 10);
    const searchSnippets = (searchResults || []).map(r => `${r.name}: ${r.snippet}`).join('\n').substring(0, 3000);

    const systemPrompt = `You are an SEO keyword research expert for a beauty e-commerce store called EauDera. Your job is to identify the best primary keyword and related/LSI keywords for an entity page.

Rules:
- Primary keyword should be what people ACTUALLY search for (not always the entity name)
- Include 5-8 related keywords that are semantically connected
- Include long-tail variations
- Consider search intent (informational, transactional, commercial)

Return ONLY valid JSON:
{
  "primary_keyword": "best primary keyword",
  "related_keywords": ["keyword1", "keyword2", "keyword3", "keyword4", "keyword5", "keyword6"],
  "long_tail_keywords": ["long tail keyword 1", "long tail keyword 2", "long tail keyword 3"],
  "search_intent": "informational|transactional|commercial",
  "estimated_difficulty": "low|medium|high"
}`;

    const userMessage = `Entity: "${entity_name}" (type: ${entity_type})

Google search results for context:
${searchSnippets}

What are the best keywords for this entity's page on EauDera?`;

    const response = await aiChat(systemPrompt, userMessage, 0.4);
    const result = parseJSON(response);

    res.json(result || { primary_keyword: entity_name, related_keywords: [], long_tail_keywords: [], search_intent: 'informational', estimated_difficulty: 'medium' });
  } catch (error) {
    console.error('[keyword-research] Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ============================================================
// ENDPOINT: SERP Research
// ============================================================
app.post('/serp-research', async (req, res) => {
  try {
    const { entity_name, entity_type, primary_keyword } = req.body;

    // Search Google for top-ranking content
    const searchResults = await webSearch(`${primary_keyword} beauty guide review`, 10);
    const detailedResults = [];

    for (const r of (searchResults || []).slice(0, 5)) {
      detailedResults.push({
        title: r.name,
        url: r.url,
        snippet: r.snippet,
      });
    }

    const systemPrompt = `You are an SEO content strategist. Analyze the top search results and provide:
1. Common headings/sections used by top-ranking pages
2. Content gaps you can exploit
3. Average content length of competitors
4. What Google rewards for this topic

Return ONLY valid JSON:
{
  "headings": ["Heading 1", "Heading 2", "Heading 3"],
  "content_gaps": ["gap1", "gap2", "gap3"],
  "avg_competitor_length": 1500,
  "min_competitor_length": 800,
  "max_competitor_length": 2500,
  "what_google_rewards": "Brief description of what content Google ranks highest",
  "recommended_outline": ["Section 1", "Section 2", "Section 3", "Section 4", "Section 5"]
}`;

    const userMessage = `Entity: "${entity_name}" (type: ${entity_type})
Primary keyword: "${primary_keyword}"

Top Google results:
${detailedResults.map((r, i) => `${i+1}. ${r.title}\n   ${r.snippet}\n   ${r.url}`).join('\n\n')}

Analyze the SERP and provide heading structure, content gaps, and recommended outline.`;

    const response = await aiChat(systemPrompt, userMessage, 0.4);
    const result = parseJSON(response);

    res.json(result || { headings: [], content_gaps: [], avg_competitor_length: 1500, min_competitor_length: 800, max_competitor_length: 2500, what_google_rewards: '', recommended_outline: [] });
  } catch (error) {
    console.error('[serp-research] Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ============================================================
// ENDPOINT: Generate SEO Content (Teacher Notes)
// ============================================================
app.post('/generate-content', async (req, res) => {
  try {
    const { entity_name, entity_type, item_data, keyword_data, serp_data, teacher_rules } = req.body;

    const primary_kw = keyword_data?.primary_keyword || entity_name;
    const related_kws = keyword_data?.related_keywords || [];
    const target_length = serp_data?.avg_competitor_length 
      ? Math.round(serp_data.avg_competitor_length * 0.85) 
      : 1500;
    const max_kw_density = 0.0085; // 0.85% of word count
    const max_kw_count = Math.round(target_length * max_kw_density);

    const systemPrompt = `You are Jarvis, an SEO content writer for EauDera, a beauty e-commerce store. You must follow these rules STRICTLY:

TEACHER RULES (MANDATORY — follow every single one):
${Object.entries(teacher_rules || {}).map(([k, v]) => `- ${k}: ${v}`).join('\n')}

ADDITIONAL RULES:
- Target word count: ${target_length} words (85% of max competitor length: ${serp_data?.max_competitor_length || 'N/A'})
- Primary keyword: "${primary_kw}" — use max ${max_kw_count} times (${max_kw_density * 100}% density)
- Related keywords: ${related_kws.join(', ')}
- Place primary keyword: first paragraph, at least one heading, meta description
- Write the ABOVE THE FOLD summary LAST (2-3 sentences max)
- No paragraph > 3-5 sentences
- Content must be for a beauty e-commerce store (EauDera) that sells verified authentic products
- Include internal linking opportunities to related brands, concerns, ingredients, and categories

ENTITY TYPE SPECIFIC CONTENT:
${getEntityContentRules(entity_type)}

Return ONLY valid JSON:
{
  "above_fold": "2-3 sentence summary for above the fold",
  "seo_content": "<h2>Heading 1</h2><p>Content...</p><h2>Heading 2</h2><p>Content...</p>... (full HTML content)",
  "meta_title": "Meta title (max 60 chars)",
  "meta_description": "Meta description (max 155 chars)",
  "primary_keyword": "${primary_kw}",
  "related_keywords": ${JSON.stringify(related_kws)},
  "verified_source": true/false,
  ${getEntitySpecificFields(entity_type)}
}`;

    const userMessage = `Generate SEO content for:
Entity: "${entity_name}" (type: ${entity_type})
Item data: ${JSON.stringify(item_data)}

SERP Research:
- Recommended outline: ${(serp_data?.recommended_outline || []).join(' → ')}
- Content gaps to exploit: ${(serp_data?.content_gaps || []).join(', ')}
- What Google rewards: ${serp_data?.what_google_rewards || 'Comprehensive, authoritative content'}

Write the complete SEO content following ALL Teacher Rules. Return valid JSON only.`;

    const response = await aiChat(systemPrompt, userMessage, 0.7);
    const result = parseJSON(response);

    res.json(result || { above_fold: '', seo_content: '', meta_title: '', meta_description: '', primary_keyword: primary_kw, related_keywords: related_kws, verified_source: false });
  } catch (error) {
    console.error('[generate-content] Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ============================================================
// ENTITY TYPE CONTENT RULES
// ============================================================
function getEntityContentRules(entityType) {
  const rules = {
    ingredient: `For INGREDIENT pages, include:
- What the ingredient is and where it comes from
- How it works (mechanism of action)
- Benefits for skin/hair
- Safety profile and who should use it / avoid it
- Product types that contain this ingredient
- How to use products with this ingredient
- Side effects and precautions
- "View Products" — mention that users can browse products containing this ingredient
- Safety rating must be one of: "safe", "moderate", "caution"
- Categories like: Humectant, Exfoliant, Antioxidant, Emollient, etc.`,

    brand: `For BRAND pages, include:
- Brand history and founding story
- Philosophy and what makes them unique
- Best-selling products at EauDera
- Brand certifications (cruelty-free, vegan, clean beauty)
- Why EauDera carries this brand (verification)
- "View Products" — link to brand's product archive`,

    concern: `For CONCERN pages, include:
- What this concern is and who it affects
- Causes and triggers
- Best ingredients for this concern
- Recommended product types
- Expert tips and routines
- "View Products" — link to concern's product archive`,

    fragrance_family: `For FRAGRANCE FAMILY pages, include:
- What defines this fragrance family
- Key notes and characteristics
- Popular perfumes in this family at EauDera
- When to wear (season, occasion)
- How to layer fragrances from this family
- "View Products" — link to fragrance family's product archive`,

    clean_beauty: `For CLEAN BEAUTY pages, include:
- What this standard means
- Which ingredients are excluded
- Certifications to look for
- Brands that meet this standard at EauDera
- "View Products" — link to clean beauty product archive`,
  };

  return rules[entityType] || rules.ingredient;
}

function getEntitySpecificFields(entityType) {
  const fields = {
    ingredient: `"safety_rating": "safe|moderate|caution", "category": "Ingredient Category", "product_types": ["Type1", "Type2"], "concerns": ["Concern1", "Concern2"]`,
    brand: `"brand_description": "Short brand description", "is_cruelty_free": true/false, "is_clean_beauty": true/false`,
    concern: `"concern_description": "Short concern description", "related_ingredients": ["Ingredient1", "Ingredient2"]`,
    fragrance_family: `"family_description": "Short family description", "notes": ["Note1", "Note2", "Note3"]`,
    clean_beauty: `"standard_description": "Short standard description", "criteria": ["Criterion1", "Criterion2"]`,
  };

  return fields[entityType] || '';
}

// ============================================================
// START SERVER
// ============================================================
async function start() {
  await initZAI();
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[Jarvis Bridge] Running on http://localhost:${PORT}`);
    console.log(`[Jarvis Bridge] Endpoints:`);
    console.log(`  POST /extract-entities`);
    console.log(`  POST /check-alias`);
    console.log(`  POST /keyword-research`);
    console.log(`  POST /serp-research`);
    console.log(`  POST /generate-content`);
    console.log(`  GET  /health`);
  });
}

start();
