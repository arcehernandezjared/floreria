const mysql = require('mysql2/promise');
const logger = require('../../utils/logger');
const { query } = require('../../config/database');

// Dominio actual del catálogo PHP (almacaribeña.store venció el 01-12-2026; ahora es .es)
const PHP_SITE_URL = 'https://xn--almacaribea-beb.es';

// Todos los dominios por los que ha pasado el catálogo. Una URL de imagen que apunte
// a cualquiera de ellos se guarda en "products" como ruta relativa (uploads/floreria/x.jpg),
// así el PHP la encuentra en su propio servidor sin depender del dominio.
const DOMINIOS_PROPIOS = [
  'xn--almacaribea-beb.store', 'almacaribeña.store',
  'xn--almacaribea-beb.es',    'almacaribeña.es',
];

function aRutaRelativa(url) {
  if (!url) return null;
  const limpia = String(url).trim();
  if (!limpia) return null;
  if (!/^https?:\/\//i.test(limpia)) return limpia.replace(/^\/+/, '');
  try {
    const u = new URL(limpia);
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    const propio = DOMINIOS_PROPIOS.some(d => new URL(`https://${d}`).hostname === host);
    if (propio) return decodeURIComponent(u.pathname).replace(/^\/+/, '');
  } catch { /* URL rara: se deja igual */ }
  return limpia;
}

let pool = null;

function getPool() {
  if (pool) return pool;
  if (!process.env.PHP_CATALOG_DB_HOST) return null;

  pool = mysql.createPool({
    host: process.env.PHP_CATALOG_DB_HOST,
    port: parseInt(process.env.PHP_CATALOG_DB_PORT) || 3306,
    user: process.env.PHP_CATALOG_DB_USER,
    password: process.env.PHP_CATALOG_DB_PASS,
    database: process.env.PHP_CATALOG_DB_NAME,
    waitForConnections: true,
    connectionLimit: 3,
    queueLimit: 0,
    charset: 'utf8mb4',
    connectTimeout: 10000,
  });
  return pool;
}

// Migración idempotente: agrega columna de enlace si no existe.
// Tabla destino: "products" — es la que alimenta el catálogo público (index.php#shop, producto.php).
// ("store_products" es una tabla aparte para el panel de "tienda" / crea-arreglo-detalle, no es el catálogo público).
async function ensureSyncSchema() {
  const p = getPool();
  if (!p) {
    logger.warn('PHP_CATALOG_DB_HOST no configurado — sincronización con catálogo PHP desactivada');
    return;
  }
  try {
    await p.query('ALTER TABLE products ADD COLUMN floreria_id INT NULL UNIQUE');
    logger.info('phpCatalogSync: columna floreria_id agregada a products');
  } catch (e) {
    if (!/Duplicate column/i.test(e.message)) logger.warn(`phpCatalogSync ensureSyncSchema: ${e.message}`);
  }
}

async function findOrCreateCategoria(p, nombreCategoria) {
  const nombre = (nombreCategoria || 'General').trim();
  const [rows] = await p.query('SELECT id FROM categories WHERE name = ? AND type = "categoria" LIMIT 1', [nombre]);
  if (rows.length) return rows[0].id;
  const [result] = await p.query(
    'INSERT INTO categories (name, type) VALUES (?, "categoria")',
    [nombre]
  );
  return result.insertId;
}

// Crea, actualiza o elimina el producto en "products" según floreria_id.
// "products" no tiene columna is_active — si el arreglo se desactiva, se borra la fila
// (no afecta a florería, solo deja de mostrarse en el catálogo público del PHP).
//
// Reglas para no duplicar ni perder fotos:
//  1. Se busca la fila por floreria_id.
//  2. Si no hay, se busca una fila SIN vínculo (floreria_id NULL) con el mismo nombre
//     y se vincula/actualiza esa en vez de crear otra.
//  3. Nunca se borra la foto del catálogo: si el arreglo no trae imagen, se conserva
//     la que ya tenía la fila (y se copia de vuelta a florería para que se vea ahí también).
async function syncArreglo(arreglo) {
  const p = getPool();
  if (!p) return;

  const isActive = arreglo.disponible_externo === false || arreglo.disponible_externo === 0 ? false : true;
  const floreriaId = parseInt(arreglo.id, 10);

  try {
    if (!isActive) {
      await desactivarArreglo(floreriaId);
      return;
    }

    const categoryId = await findOrCreateCategoria(p, arreglo.categoria);
    const imagePath = aRutaRelativa(arreglo.imagen_url);

    let [filas] = await p.query('SELECT id, image_path FROM products WHERE floreria_id = ? LIMIT 1', [floreriaId]);

    if (!filas.length && arreglo.nombre) {
      // Producto que ya existía en el catálogo pero nunca quedó vinculado: se reutiliza.
      [filas] = await p.query(
        `SELECT id, image_path FROM products
         WHERE floreria_id IS NULL AND LOWER(TRIM(name)) = LOWER(TRIM(?))
         ORDER BY (image_path IS NULL OR image_path = ''), id
         LIMIT 1`,
        [arreglo.nombre]
      );
      if (filas.length) {
        await p.query('UPDATE products SET floreria_id = ? WHERE id = ?', [floreriaId, filas[0].id]);
        logger.info(`phpCatalogSync: vinculado "${arreglo.nombre}" existente (products.id=${filas[0].id}) con floreria_id=${floreriaId}`);
      }
    }

    if (filas.length) {
      const fila = filas[0];
      const imagenFinal = imagePath || fila.image_path || null;
      await p.query(
        `UPDATE products SET name=?, description=?, price=?, image_path=?, category_id=?
         WHERE id=?`,
        [arreglo.nombre, arreglo.descripcion || null, arreglo.precio_venta, imagenFinal, categoryId, fila.id]
      );
      if (!imagePath && fila.image_path) await copiarImagenAFloreria(floreriaId, fila.image_path);
      logger.info(`phpCatalogSync: actualizado "${arreglo.nombre}" en products (floreria_id=${floreriaId})`);
    } else {
      await p.query(
        `INSERT INTO products (floreria_id, name, description, price, image_path, category_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [floreriaId, arreglo.nombre, arreglo.descripcion || null, arreglo.precio_venta, imagePath, categoryId]
      );
      logger.info(`phpCatalogSync: creado "${arreglo.nombre}" en products (floreria_id=${floreriaId})`);
    }
  } catch (e) {
    logger.error(`phpCatalogSync syncArreglo: ${e.message}`);
  }
}

// Si el arreglo en florería no tiene foto pero el catálogo sí, se la copia a florería.
async function copiarImagenAFloreria(catalogoId, imagePath) {
  try {
    const primera = String(imagePath).split(',')[0].trim();
    if (!primera) return;
    const url = /^https?:\/\//i.test(primera) ? primera : `${PHP_SITE_URL}/${primera.replace(/^\/+/, '')}`;
    await query(
      `UPDATE catalogo SET imagen_url = ? WHERE id = ? AND (imagen_url IS NULL OR imagen_url = '')`,
      [url, catalogoId]
    );
  } catch (e) {
    logger.warn(`phpCatalogSync copiarImagenAFloreria: ${e.message}`);
  }
}

// Quita el arreglo del catálogo público (borra la fila — "products" no tiene soft-delete)
async function desactivarArreglo(catalogoId) {
  const p = getPool();
  if (!p) return;
  try {
    await p.query('DELETE FROM products WHERE floreria_id = ?', [catalogoId]);
    logger.info(`phpCatalogSync: removido de products floreria_id=${catalogoId}`);
  } catch (e) {
    logger.error(`phpCatalogSync desactivarArreglo: ${e.message}`);
  }
}

// Importa a florería los productos que ya existían en el catálogo PHP
// (creados directamente ahí, sin floreria_id). Idempotente: solo trae los
// que aún no tienen vínculo, así que se puede llamar varias veces sin duplicar.
async function importarDesdePhp() {
  const p = getPool();
  if (!p) return { importados: 0, mensaje: 'Catálogo PHP no configurado' };

  const [productos] = await p.query('SELECT * FROM products WHERE floreria_id IS NULL');
  const resultados = [];

  for (const prod of productos) {
    let categoriaNombre = 'General';
    if (prod.category_id) {
      const [cats] = await p.query('SELECT name FROM categories WHERE id = ?', [prod.category_id]);
      if (cats.length) categoriaNombre = cats[0].name;
    }

    let imagenUrl = null;
    if (prod.image_path) {
      const primeraImagen = prod.image_path.split(',')[0].trim();
      imagenUrl = primeraImagen.startsWith('http') ? primeraImagen : `${PHP_SITE_URL}/${primeraImagen}`;
    }

    const result = await query(
      `INSERT INTO catalogo (nombre, descripcion, imagen_url, precio_venta, categoria, margen_minimo, disponible_externo)
       VALUES (?, ?, ?, ?, ?, 30, 1)`,
      [prod.name, prod.description || null, imagenUrl, prod.price, categoriaNombre]
    );
    const catalogoId = result.insertId;

    await p.query('UPDATE products SET floreria_id = ? WHERE id = ?', [catalogoId, prod.id]);
    resultados.push({ nombre: prod.name, catalogo_id: catalogoId });
    logger.info(`phpCatalogSync importar: "${prod.name}" → catalogo_id=${catalogoId}`);
  }

  return { importados: resultados.length, productos: resultados };
}

module.exports = { ensureSyncSchema, syncArreglo, desactivarArreglo, importarDesdePhp };
