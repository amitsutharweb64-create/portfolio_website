import express from 'express';
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import cloudinary from '../config/cloudinary.js';
import { protect } from '../middleware/auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const uploadsDir = path.join(__dirname, '..', 'uploads');

if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

const router = express.Router();

// Memory storage for buffer processing
const storage = multer.memoryStorage();

// File filter with validation for images and PDF
const fileFilter = (req, file, cb) => {
  const allowedImageMimes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
  const allowedDocMimes = ['application/pdf'];

  if (allowedImageMimes.includes(file.mimetype) || allowedDocMimes.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error('Invalid file type. Only JPEG, PNG, WEBP images and PDF documents are allowed.'), false);
  }
};

const upload = multer({
  storage,
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB limit
  },
  fileFilter,
});

const isConfiguredValue = (value) => {
  const normalized = value?.trim();
  return Boolean(normalized) && !/^your_(cloud_name|api_key|api_secret)$/i.test(normalized);
};

const getMissingCloudinaryVariables = () => [
  ['CLOUDINARY_CLOUD_NAME', process.env.CLOUDINARY_CLOUD_NAME],
  ['CLOUDINARY_API_KEY', process.env.CLOUDINARY_API_KEY],
  ['CLOUDINARY_API_SECRET', process.env.CLOUDINARY_API_SECRET],
].filter(([, value]) => !isConfiguredValue(value)).map(([name]) => name);

const sanitizeCloudinaryMessage = (message) => {
  if (typeof message !== 'string' || !message.trim()) {
    return 'Unknown Cloudinary upload error';
  }

  return message
    .replace(/[\r\n\t]+/g, ' ')
    .replace(
      /\b(api[_-]?secret|api[_-]?key|signature|token|authorization)\b(\s*(?:[:=]\s*|\s+))(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi,
      '$1$2[redacted]'
    )
    .replace(
      /([?&](?:api[_-]?secret|api[_-]?key|signature|token|authorization)=)[^&\s]+/gi,
      '$1[redacted]'
    )
    .trim()
    .slice(0, 500);
};

const getCloudinaryHttpStatus = (error) => {
  const status = Number(error?.http_code);
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : 'unknown';
};

// @desc    Upload image or resume file (Cloudinary in production, local fallback in development)
// @route   POST /api/upload
// @access  Private (Admin only)
router.post('/', protect, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'Please attach a file to upload' });
    }

    const isPdf = req.file.mimetype === 'application/pdf';
    const folderName = isPdf ? 'portfolio_resumes' : 'portfolio_uploads';
    const resourceType = isPdf ? 'raw' : 'image';

    const isProduction = process.env.NODE_ENV === 'production';
    const missingCloudinaryVariables = getMissingCloudinaryVariables();
    const hasCloudinary = missingCloudinaryVariables.length === 0;

    // Hosted filesystems are often ephemeral. Never report a successful local
    // upload in production because that URL can disappear after a restart.
    if (isProduction && !hasCloudinary) {
      return res.status(503).json({
        success: false,
        code: 'CLOUDINARY_NOT_CONFIGURED',
        message: `Media upload is unavailable. Configure ${missingCloudinaryVariables.join(', ')} in the hosting dashboard and redeploy.`,
      });
    }

    // If Cloudinary is configured with real credentials, upload to cloud
    if (hasCloudinary) {
      try {
        const result = await new Promise((resolve, reject) => {
          const uploadStream = cloudinary.uploader.upload_stream(
            {
              folder: folderName,
              resource_type: resourceType,
              use_filename: true,
            },
            (error, res) => {
              if (error) reject(error);
              else resolve(res);
            }
          );
          uploadStream.end(req.file.buffer);
        });

        return res.status(200).json({
          success: true,
          message: 'File uploaded successfully to Cloudinary',
          url: result.secure_url,
          public_id: result.public_id,
          format: result.format || (isPdf ? 'pdf' : 'png'),
          bytes: result.bytes,
        });
      } catch (cloudErr) {
        const providerStatus = getCloudinaryHttpStatus(cloudErr);
        const providerMessage = sanitizeCloudinaryMessage(cloudErr?.message);

        // Do not log the provider error object: it can contain request credentials.
        console.error(`Cloudinary upload failed: status=${providerStatus}; message=${providerMessage}`);

        if (isProduction) {
          return res.status(502).json({
            success: false,
            code: 'CLOUDINARY_UPLOAD_FAILED',
            message: 'Cloudinary could not save this file. Your existing image or resume URL was not changed; please try again.',
          });
        }
      }
    }

    // Local development fallback only. Existing /uploads files remain served by server.js.
    const ext = path.extname(req.file.originalname) || (isPdf ? '.pdf' : '.png');
    const safeBase = path.basename(req.file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
    const fileName = `${Date.now()}_${safeBase}${ext}`;
    const filePath = path.join(uploadsDir, fileName);

    await fs.promises.writeFile(filePath, req.file.buffer);

    // Keep local URLs portable across frontend hosts and browser tabs.
    const fileUrl = `/uploads/${fileName}`;

    return res.status(200).json({
      success: true,
      message: 'File uploaded successfully (local storage)',
      url: fileUrl,
      public_id: fileName,
      format: ext.replace('.', ''),
      bytes: req.file.size,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Server error during file upload',
    });
  }
});

export default router;
