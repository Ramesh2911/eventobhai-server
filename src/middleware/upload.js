const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

let uploadDir = path.join(__dirname, '..', '..', 'uploads');
if (process.env.UPLOAD_DIR) {
  try {
    const custom = path.resolve(process.env.UPLOAD_DIR);
    if (!fs.existsSync(custom)) fs.mkdirSync(custom, { recursive: true });
    fs.accessSync(custom, fs.constants.W_OK);
    uploadDir = custom;
  } catch (e) {
    console.warn('[upload] UPLOAD_DIR not writable, using default dir:', e.message);
  }
}
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const ALLOWED = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const sub = (req.params && req.params.folder) || 'misc';
    const dir = path.join(uploadDir, path.basename(String(sub)));
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED.includes(file.mimetype)) {
      const err = new Error('Only image files are allowed (JPEG, PNG, WebP, GIF)');
      err.status = 400;
      return cb(err);
    }
    cb(null, true);
  },
});

module.exports = { upload, uploadDir };
