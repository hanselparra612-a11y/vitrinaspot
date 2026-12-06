import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';

let cachedClient = null;
let cachedConfigKey = '';

function getR2Config() {
  const accountId = (process.env.R2_ACCOUNT_ID || '').trim();
  const accessKeyId = (process.env.R2_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (process.env.R2_SECRET_ACCESS_KEY || '').trim();
  const bucketName = (process.env.R2_BUCKET_NAME || 'spotplay-videos-vidos').trim();
  const publicBaseUrl = (process.env.R2_PUBLIC_URL || '').trim().replace(/\/+$/, '');

  const configured = Boolean(accountId && accessKeyId && secretAccessKey && publicBaseUrl);
  return { configured, accountId, accessKeyId, secretAccessKey, bucketName, publicBaseUrl };
}

function getR2Client() {
  const cfg = getR2Config();
  if (!cfg.configured) return null;

  const key = `${cfg.accountId}:${cfg.accessKeyId}:${cfg.bucketName}`;
  if (!cachedClient || cachedConfigKey !== key) {
    cachedClient = new S3Client({
      region: 'auto',
      endpoint: `https://${cfg.accountId}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey,
      },
    });
    cachedConfigKey = key;
  }
  return { client: cachedClient, cfg };
}

function guessMimeType(filePath, hint) {
  if (hint && typeof hint === 'string') return hint;
  const ext = path.extname(filePath || '').toLowerCase();
  const map = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.mp4': 'video/mp4',
    '.mov': 'video/quicktime',
    '.webm': 'video/webm',
    '.m4v': 'video/x-m4v',
  };
  return map[ext] || 'application/octet-stream';
}

export function isR2Configured() {
  return getR2Config().configured;
}

/**
 * Sube un archivo local a Cloudflare R2 bajo vitrina/<folder>/...
 * Retorna la URL pública o null si R2 no está configurado o falla.
 */
export async function uploadFileToR2(filePath, folder = 'photos', contentTypeHint = null) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const bundle = getR2Client();
    if (!bundle) return null;

    const { client, cfg } = bundle;
    const ext = path.extname(filePath).toLowerCase() || (folder === 'videos' ? '.mp4' : '.jpg');
    const rand = crypto.randomBytes(6).toString('hex');
    const key = `vitrina/${folder}/${Date.now()}-${rand}${ext}`;
    const contentType = guessMimeType(filePath, contentTypeHint);
    const body = fs.readFileSync(filePath);

    await client.send(
      new PutObjectCommand({
        Bucket: cfg.bucketName,
        Key: key,
        Body: body,
        ContentType: contentType,
        CacheControl: 'public, max-age=31536000, immutable',
      })
    );

    return `${cfg.publicBaseUrl}/${key}`;
  } catch (err) {
    console.error('⚠️ [R2] Error subiendo archivo a Cloudflare R2:', err.message);
    return null;
  }
}
