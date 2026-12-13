const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { authenticateToken } = require('../middleware/auth');
const Article = require('../models/Articles');
const cloudinary = require('../utils/cloudinary');

const router = express.Router();

// config temporary dir
const UPLOAD_DIR = path.join(__dirname, '../uploads');
if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

const upload = multer({ dest: UPLOAD_DIR });

const multipart = multer({
  dest: os.tmpdir(),
  limits: { fileSize: 10 * 1024 * 1024, files: 2 },
}).fields([{ name: 'file', maxCount: 1 }, { name: 'pdf', maxCount: 1 }]);

function parseAttachment(req, res, next) {
  multipart(req, res, error => {
    if (error) return res.status(400).json({ error: 'Upload one PDF and one optional image, up to 10 MB each.' });
    next();
  });
}

async function removeAsset(publicId) {
  if (!publicId) return;
  try {
    await cloudinary.uploader.destroy(publicId, { invalidate: true });
  } catch (error) {
    console.error('Unable to remove Cloudinary asset', error.message);
  }
}

async function saveWithPdf(req, res) {
  const { title, summary, content, removePdf } = req.body;
  const pdf = req.files?.pdf?.[0];
  const image = req.files?.file?.[0];
  let uploadedPdf;
  let uploadedImage;
  try {
    if (pdf) {
      const handle = await fs.promises.open(pdf.path, 'r');
      try {
        const signature = Buffer.alloc(5);
        await handle.read(signature, 0, signature.length, 0);
        if (signature.toString() !== '%PDF-') {
          return res.status(400).json({ error: 'Choose a valid PDF file.' });
        }
      } finally {
        await handle.close();
      }
    }

    const { id } = req.params;
    const article = id ? await Article.findById(id) : new Article();
    if (!article) return res.status(404).json({ error: 'Article not found' });
    for (const [key, value] of Object.entries({ title, summary, content })) {
      if (value !== undefined) article[key] = value;
    }
    await article.validate();

    const oldPdf = article.pdfPublicId;
    const oldImage = article.imagePublicId;
    if (pdf) {
      uploadedPdf = await cloudinary.uploader.upload(pdf.path, {
        folder: 'entyre/publications',
        resource_type: 'image',
        allowed_formats: ['pdf'],
      });
      article.pdfUrl = uploadedPdf.secure_url;
      article.pdfPublicId = uploadedPdf.public_id;
    } else if (removePdf === 'true') {
      article.pdfUrl = undefined;
      article.pdfPublicId = undefined;
    }

    if (image) {
      uploadedImage = await cloudinary.uploader.upload(image.path, { folder: 'entyre' });
      article.imageUrl = uploadedImage.secure_url;
      article.imagePublicId = uploadedImage.public_id;
    }

    const saved = await article.save();
    uploadedPdf = undefined;
    uploadedImage = undefined;
    await Promise.all([
      oldPdf !== saved.pdfPublicId && removeAsset(oldPdf),
      oldImage !== saved.imagePublicId && removeAsset(oldImage),
    ]);
    return res.status(id ? 200 : 201).json(saved);
  } catch (error) {
    await Promise.all([removeAsset(uploadedPdf?.public_id), removeAsset(uploadedImage?.public_id)]);
    if (error.name === 'VersionError') {
      return res.status(409).json({ error: 'The article changed. Reload it and try again.' });
    }
    console.error('Unable to save publication attachment', error.message);
    return res.status(400).json({ error: 'Unable to save the article and its attachment.' });
  } finally {
    await Promise.allSettled([pdf, image].filter(Boolean).map(file => fs.promises.unlink(file.path)));
  }
}

router.post('/pdf', authenticateToken, parseAttachment, saveWithPdf);
router.put('/:id/pdf', authenticateToken, parseAttachment, saveWithPdf);

// fetch all articles
router.get('/', async (req, res) => {
  try {
    const articles = await Article.find().sort({ createdAt: -1 });
    res.json(articles);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch articles' });
  }
});

// fetch single articles
router.get('/:id', async (req, res) => {
  try {
    const article = await Article.findById(req.params.id);
    if (!article) return res.status(404).json({ error: 'Article not found' });
    res.json(article);
  } catch (err) {
    res.status(500).json({ error: 'Error fetching article' });
  }
});

// create article
router.post('/', upload.single('file'), async (req, res) => {
  try {
    let imageUrl = null;
    let imagePublicId = null;

    if (req.file) {
      const result = await cloudinary.uploader.upload(req.file.path, {
        folder: 'entyre',
      });
      imageUrl = result.secure_url;
      imagePublicId = result.public_id;

      await fs.promises.unlink(req.file.path);
    }

    const { title, summary, content } = req.body;
    const newArticle = new Article({ title, summary, content, imageUrl, imagePublicId });
    const saved = await newArticle.save();
    res.status(201).json(saved);
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: 'Failed to create article' });
  }
});

// editing
router.put('/:id', upload.single('file'), async (req, res) => {
  try {
    const { title, summary, content } = req.body;
    const article = await Article.findById(req.params.id);
    if (!article) return res.status(404).json({ error: 'Article not found' });

    if (req.file) {
      if (article.imagePublicId) {
        await cloudinary.uploader.destroy(article.imagePublicId);
      }

      const result = await cloudinary.uploader.upload(req.file.path, {
        folder: 'entyre',
      });
      article.imageUrl = result.secure_url;
      article.imagePublicId = result.public_id;

      await fs.promises.unlink(req.file.path);
    }

    article.title = title ?? article.title;
    article.summary = summary ?? article.summary;
    article.content = content ?? article.content;

    const updated = await article.save();
    res.json(updated);
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: 'Failed to update article' });
  }
});

// delete
router.delete('/:id', async (req, res) => {
  try {
    const article = await Article.findByIdAndDelete(req.params.id);
    if (!article) return res.status(404).json({ error: 'Article not found' });

    await removeAsset(article.pdfPublicId);
    if (article.imagePublicId) {
      await cloudinary.uploader.destroy(article.imagePublicId);
    }
    res.json({ message: 'Deleted successfully', article });
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: 'Failed to delete article' });
  }
});

module.exports = router;
