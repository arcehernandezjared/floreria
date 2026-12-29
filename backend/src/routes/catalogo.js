const router = require('express').Router();
const ctrl = require('../controllers/catalogoController');
const { authMiddleware } = require('../middleware/auth');
const multer = require('multer');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/image\/(jpeg|png|webp|gif)/.test(file.mimetype)) cb(null, true);
    else cb(new Error('Solo se permiten imágenes (JPG, PNG, WEBP)'));
  }
});

router.use(authMiddleware);

router.get('/', ctrl.getCatalogo);
router.get('/categorias', ctrl.getCategoriasCatalogo);
router.get('/ventas', ctrl.getVentas);
router.get('/ventas/:id/detalle', ctrl.getVentaDetalle);
router.delete('/ventas/:id', ctrl.revertirVenta);
router.post('/recalcular-costos', ctrl.recalcularCostos);
router.get('/duplicados', ctrl.getDuplicados);
router.post('/limpiar-duplicados', ctrl.limpiarDuplicados);
router.post('/migrar-imagenes-cloudinary', ctrl.migrarImagenesCloudinary);
router.post('/venta', ctrl.registrarVenta);
router.post('/venta-lote', ctrl.registrarVentaLote);
router.post('/venta-pos', ctrl.registrarVentaPOS);
router.post('/upload-imagen', upload.single('imagen'), ctrl.uploadImagen);
router.post('/venta-personalizada', ctrl.ventaPersonalizada);
router.post('/importar-php', ctrl.importarDesdePhp);
router.get('/:id', ctrl.getArregloConFicha);
router.post('/', ctrl.createArreglo);
router.put('/:id', ctrl.updateArreglo);
router.delete('/:id', ctrl.deleteArreglo);

module.exports = router;
