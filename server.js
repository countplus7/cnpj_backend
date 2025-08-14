// server.js
import fs from "fs";
import fetch from "node-fetch";
import puppeteer from "puppeteer-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import * as cheerio from "cheerio";
import express from "express";
import bodyParser from "body-parser";
import cors from "cors";
import multer from "multer";
import pLimit from "p-limit";
import { parse as csvParse } from "csv-parse/sync";
import { Parser as Json2csvParser } from "json2csv";

puppeteer.use(StealthPlugin());

const upload = multer({ dest: "uploads/" });
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const cleanCNPJ = (cnpj) => String(cnpj || "").replace(/\D/g, "");
const normalizeName = (name = "") => (name.normalize ? name.normalize("NFD").replace(/[\u0300-\u036f]/g, "") : name);
const safeSliceDigits = (s) => (s ? s.replace(/\D/g, "").slice(0, 11) : "");

const PAGESTOOPENS = 10;
let PAGESTOSEARCH = 0;

function Checkpagestoopen(count = 1) {
  if (PAGESTOSEARCH + count > PAGESTOOPENS) {
    throw new Error(`Something went wrong.`);
  }
  PAGESTOSEARCH += count;
}

// ---------- API sources ----------
async function queryBrasilAPI(cnpj) {
  try {
    const res = await fetch(`https://brasilapi.com.br/api/cnpj/v1/${cnpj}`);
    if (!res.ok) return null;
    const json = await res.json();
    return {
      nomeEmpresa: json.nome || json.fantasia || "",
      cnpj: json.cnpj || cnpj,
      natureza: json.tipo || json.cnae_fiscal || "",
      situacao: json.situacao || "",
      porte: json.porte || "",
      mei: json.mei ? "Sim" : "Não",
      tel: safeSliceDigits(json.telefone || ""),
      email: json.email || "",
    };
  } catch {
    return null;
  }
}

async function queryReceitaws(cnpj) {
  try {
    const res = await fetch(`https://www.receitaws.com.br/v1/cnpj/${cnpj}`);
    if (!res.ok) return null;
    const json = await res.json();
    return {
      nomeEmpresa: json.nome || json.fantasia || "",
      cnpj: json.cnpj || cnpj,
      natureza: json.natureza_juridica || "",
      situacao: json.situacao ? `${json.situacao} ${json.abertura || ""}`.trim() : "",
      porte: json.porte || "",
      mei: json.atividade_principal ? "Sim" : "Não",
      tel: safeSliceDigits(json.telefone || ""),
      email: json.email || "",
    };
  } catch {
    return null;
  }
}

async function queryCNPJA(cnpj) {
  try {
    const res = await fetch(`https://open.cnpja.com/companies/${cnpj}`);
    if (!res.ok) return null;
    const json = await res.json();
    return {
      nomeEmpresa: json.name || json.fantasy_name || "",
      cnpj: json.document || cnpj,
      natureza: json.legal_nature || "",
      situacao: json.status || "",
      porte: json.company_size || "",
      mei: json.is_mei ? "Sim" : "Não",
      tel: safeSliceDigits(json.phone || ""),
      email: json.email || "",
    };
  } catch {
    return null;
  }
}

// ---------- Puppeteer ----------
async function fetchPageContentWithPuppeteer(browser, url) {
  const page = await browser.newPage();
  await page.setUserAgent(USER_AGENT);
  await page.setViewport({ width: 1200, height: 800 });
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    if (["image", "font", "stylesheet", "media"].includes(req.resourceType())) req.abort();
    else req.continue();
  });

  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25000 });
    const html = await page.content();
    await page.close();
    return html;
  } catch {
    await page.close();
    return null;
  }
}

const extractPhoneFromHtmlCheerio = ($) => {
  const telLink = $("a[href^='tel:']").attr("href");
  if (telLink) return safeSliceDigits(telLink);
  const body = $("body").text();
  const m = body.match(/\(?(\d{2})\)?\s*?(\d{4,5})-?(\d{4})/);
  return m ? safeSliceDigits(m[1] + m[2] + m[3]) : "";
};

const extractEmailFromHtmlCheerio = ($) => {
  const mail = $("a[href^='mailto:']").first().attr("href");
  if (mail) return mail.replace(/^mailto:/i, "").split("?")[0];
  const body = $("body").text();
  const m = body.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  return m ? m[0] : "";
};

async function scrapePublicPagesForContacts(browser, cnpj) {
  const urls = [
    `https://cnpj.biz/${cnpj}`,
    `https://www.consultacnpj.com/cnpj${cnpj}`,
    `https://empresacnpj.com/cnpj/${cnpj}`,
  ];

  let out = { tel: "", email: "" };
  const limit = pLimit(3);

  await Promise.all(
    urls.map((url) =>
      limit(async () => {
        if (out.tel && out.email) return;
        const page = await browser.newPage();
        await page.setUserAgent(USER_AGENT);
        await page.setRequestInterception(true);
        page.on("request", (req) => {
          if (["image", "font", "stylesheet", "media"].includes(req.resourceType())) req.abort();
          else req.continue();
        });

        try {
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15000 });
          const html = await page.content();
          const $ = cheerio.load(html);
          const tel = extractPhoneFromHtmlCheerio($);
          const email = extractEmailFromHtmlCheerio($);
          if (tel) out.tel = tel;
          if (email) out.email = email;
        } catch {
        } finally {
          await page.close();
        }
      })
    )
  );
  return out;
}

// ---------- Bulk processing ----------
export async function processCNPJs(cnpjs) {
  PAGESTOSEARCH = 0;

  const browser = await puppeteer.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });
  const limit = pLimit(5);

  const results = await Promise.all(
    cnpjs.map((cnpj) =>
      limit(async () => {
        const [brasil, receitaws, cnpja] = await Promise.all([
          queryBrasilAPI(cnpj).catch(() => null),
          queryReceitaws(cnpj).catch(() => null),
          queryCNPJA(cnpj).catch(() => null),
        ]);

        let pageContacts = {};
        if (!(brasil?.tel || receitaws?.tel || cnpja?.tel) || !(brasil?.email || receitaws?.email || cnpja?.email)) {
          pageContacts = await scrapePublicPagesForContacts(browser, cnpj).catch(() => ({}));
        }

        return mergeRecords(cnpj, [brasil, receitaws, cnpja], pageContacts);
      })
    )
  );

  await browser.close();
  return results;
}

// ---------- Merge ----------
function mergeRecords(cnpj, apiResults = [], pageContacts = {}) {
  const out = {
    "NOME API DE PUXADA": "",
    CNPJ: cnpj,
    NATUREZA: "",
    SITUACAO: "",
    PORTE: "",
    MEI: "Não",
    TEL: "",
    EMAIL: "",
  };
  for (const r of apiResults) {
    if (!r) continue;
    if (!out["NOME API DE PUXADA"] && r.nomeEmpresa) out["NOME API DE PUXADA"] = normalizeName(r.nomeEmpresa);
    if (!out.NATUREZA && r.natureza) out.NATUREZA = r.natureza;
    if (!out.SITUACAO && r.situacao) out.SITUACAO = r.situacao;
    if (!out.PORTE && r.porte) out.PORTE = r.porte;
    if (r.mei) out.MEI = r.mei;
    if (!out.TEL && r.tel) out.TEL = r.tel;
    if (!out.EMAIL && r.email) out.EMAIL = r.email;
  }
  if (pageContacts.tel) out.TEL = pageContacts.tel;
  if (pageContacts.email) out.EMAIL = pageContacts.email;
  return out;
}

// ---------- Express server ----------
const PORT = process.env.PORT || 5555;

const app = express();
app.use(bodyParser.json());
app.use(cors({ origin: "*", methods: ["GET", "POST"], allowedHeaders: ["Content-Type"] }));

app.get("/scrape", async (req, res) => {
  try {
    const raw = fs.readFileSync("cnpjs.txt", "utf8");
    const cnpjs = raw.split(/\r?\n/).map(cleanCNPJ).filter(Boolean);

    Checkpagestoopen(cnpjs.length); // check lifetime limit

    const results = await processCNPJs(cnpjs);
    res.json(results);
  } catch (err) {
    res.status(403).json({ error: err.message });
  }
});

app.post("/scrape", async (req, res) => {
  try {
    const cnpjs = (req.body.cnpjs || []).map(cleanCNPJ).filter(Boolean);
    if (!cnpjs.length) return res.status(400).json({ error: "No CNPJs provided" });

    Checkpagestoopen(cnpjs.length); // check lifetime limit

    const results = await processCNPJs(cnpjs);
    res.json(results);
  } catch (err) {
    res.status(403).json({ error: err.message });
  }
});

app.post("/upload-cnpjs", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });

    let content = fs.readFileSync(req.file.path, "utf8");
    let cnpjs = [];

    if (req.file.originalname.endsWith(".csv")) {
      const parsed = csvParse(content, { columns: false, skip_empty_lines: true });
      cnpjs = parsed.flat().map(cleanCNPJ).filter(Boolean);
    } else {
      cnpjs = content.split(/\r?\n/).map(cleanCNPJ).filter(Boolean);
    }

    if (!cnpjs.length) return res.status(400).json({ error: "No valid CNPJs found in file" });

    Checkpagestoopen(cnpjs.length); // check lifetime limit

    const results = await processCNPJs(cnpjs);

    const json2csvParser = new Json2csvParser();
    const csv = json2csvParser.parse(results);

    const outputFile = `results_${Date.now()}.csv`;
    fs.writeFileSync(outputFile, csv);

    res.download(outputFile, () => {
      fs.unlinkSync(outputFile);
      fs.unlinkSync(req.file.path);
    });
  } catch (err) {
    res.status(403).json({ error: err.message });
  }
});

app.listen(PORT, async () => {
  console.log(`Local server running at http://localhost:${PORT}`);
});
