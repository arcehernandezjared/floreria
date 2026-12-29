const { query, queryOne, transaction } = require('../config/database');
const logger = require('../utils/logger');
const { calcularMargen } = require('../utils/helpers');
const phpCatalogSync = require('../services/sync/phpCatalogSync');

// Calcula costo de un arreglo sumando ficha × costo_unitario actual
async function calcularCostoArreglo(catalogo_id, conn = null) {
  const q = conn
    ? (sql, params) => conn.query(sql, params).then(([rows]) => rows)
    : query;

  const items = await q(
    `SELECT fi.cantidad, i.costo_unitario
     FROM ficha_ingredientes fi
     JOIN insumos i ON fi.insumo_id = i.id
     WHERE fi.catalogo_id = ?`,
    [catalogo_id]
  );
  return items.reduce((sum, item) => sum + (parseFloat(item.cantidad) * parseFloat(item.costo_unitario)), 0);
}

// Agregar columna codigo si no existe (migración automática)
async function ensureCodigo() {
  try {
    await query('ALTER TABLE catalogo ADD COLUMN codigo VARCHAR(50) NULL DEFAULT NULL');
  } catch (_) {}
}

// Agrega la forma de pago real con la que se cobró cada venta (distinta del
// canal, que indica el origen: mostrador/whatsapp/externo/pedido)
async function ensureFormaPago() {
  try {
    await query(`ALTER TABLE ventas_floreria ADD COLUMN forma_pago ENUM('efectivo','tarjeta','sinpe') NOT NULL DEFAULT 'efectivo'`);
  } catch (_) {}
}

// Permite dividir el pago de una venta entre varios métodos (ej: mitad
// efectivo, mitad tarjeta). 'mixto' marca las filas que pertenecen a una
// venta dividida; el desglose real vive en pagos_venta, agrupado por venta_grupo.
async function ensurePagoMixto() {
  try {
    await query(`ALTER TABLE ventas_floreria MODIFY COLUMN forma_pago ENUM('efectivo','tarjeta','sinpe','mixto') NOT NULL DEFAULT 'efectivo'`);
  } catch (e) {
    logger.warn(`ensurePagoMixto (forma_pago): ${e.message}`);
  }
  try {
    await query(`ALTER TABLE ventas_floreria ADD COLUMN venta_grupo VARCHAR(40) NULL`);
  } catch (_) {}
  try {
    await query(`CREATE TABLE IF NOT EXISTS pagos_venta (
      id INT PRIMARY KEY AUTO_INCREMENT,
      venta_grupo VARCHAR(40) NOT NULL,
      metodo ENUM('efectivo','tarjeta','sinpe') NOT NULL,
      monto DECIMAL(10,2) NOT NULL,
      fecha DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX (venta_grupo)
    )`);
  } catch (e) {
    logger.warn(`ensurePagoMixto (pagos_venta): ${e.message}`);
  }
}

// Agrega 'pedido' como canal válido — ventas generadas por adelanto/saldo de pedidos
async function ensureCanalPedido() {
  try {
    await query(`ALTER TABLE ventas_floreria MODIFY COLUMN canal ENUM('mostrador','externo','whatsapp','pedido') NOT NULL DEFAULT 'mostrador'`);
  } catch (e) {
    logger.warn(`ensureCanalPedido: ${e.message}`);
  }
  // Reclasifica retroactivamente las ventas que ya existían como adelanto/saldo de pedido
  // (se identifican por la nota "Pedido #N" que se les asigna siempre al crearlas)
  try {
    const result = await query(`UPDATE ventas_floreria SET canal = 'pedido' WHERE notas LIKE 'Pedido #%' AND canal != 'pedido'`);
    if (result.affectedRows > 0) logger.info(`ensureCanalPedido: ${result.affectedRows} venta(s) reclasificadas a canal 'pedido'`);
  } catch (e) {
    logger.warn(`ensureCanalPedido retroactivo: ${e.message}`);
  }
}

async function getCatalogo(req, res) {
  try {
    const arreglos = await query(
      `SELECT c.*,
        (SELECT COALESCE(SUM(fi.cantidad * i.costo_unitario), 0)
         FROM ficha_ingredientes fi JOIN insumos i ON fi.insumo_id = i.id
         WHERE fi.catalogo_id = c.id) as costo_dinamico,
        (SELECT COUNT(*) FROM ficha_ingredientes fi WHERE fi.catalogo_id = c.id) as total_ingredientes
       FROM catalogo c
       WHERE c.activo = 1
       ORDER BY c.nombre`
    );

    const data = arreglos.map(a => ({
      ...a,
      costo_actual: parseFloat(a.costo_dinamico) || 0,
      margen_real: calcularMargen(parseFloat(a.precio_venta), parseFloat(a.costo_dinamico) || 0),
      alerta_margen: calcularMargen(parseFloat(a.precio_venta), parseFloat(a.costo_dinamico) || 0) < parseFloat(a.margen_minimo)
    }));

    res.json({ success: true, data });
  } catch (error) {
    logger.error(`getCatalogo: ${error.message}`);
    res.status(500).json({ success: false, message: error.message });
  }
}

async function getArregloConFicha(req, res) {
  try {
    const { id } = req.params;
    const arreglo = await queryOne('SELECT * FROM catalogo WHERE id = ?', [id]);
    if (!arreglo) return res.status(404).json({ success: false, message: 'Arreglo no encontrado' });

    const ingredientes = await query(
      `SELECT fi.*, i.nombre as insumo_nombre, i.unidad, i.costo_unitario,
              (fi.cantidad * i.costo_unitario) as subtotal
       FROM ficha_ingredientes fi
       JOIN insumos i ON fi.insumo_id = i.id
       WHERE fi.catalogo_id = ?`,
      [id]
    );

    const costo_actual = ingredientes.reduce((s, i) => s + parseFloat(i.subtotal), 0);
    const margen_real = calcularMargen(parseFloat(arreglo.precio_venta), costo_actual);

    res.json({ success: true, data: { ...arreglo, ingredientes, costo_actual, margen_real } });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
}

async function createArreglo(req, res) {
  try {
    const { nombre, descripcion, imagen_url, precio_venta, categoria, margen_minimo, disponible_externo, ingredientes, codigo } = req.body;
    if (!nombre || !precio_venta) {
      return res.status(400).json({ success: false, message: 'Nombre y precio son requeridos' });
    }

    let catalogoIdCreado = null;
    await transaction(async (conn) => {
      const [result] = await conn.query(
        `INSERT INTO catalogo (nombre, descripcion, imagen_url, precio_venta, categoria, margen_minimo, disponible_externo, codigo)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [nombre, descripcion || null, imagen_url || null, precio_venta, categoria || 'General', margen_minimo || 30, disponible_externo !== false ? 1 : 0, codigo || null]
      );
      const catalogoId = result.insertId;
      catalogoIdCreado = catalogoId;

      if (ingredientes && ingredientes.length > 0) {
        const ingsMap = new Map();
        for (const ing of ingredientes) {
          if (ingsMap.has(ing.insumo_id)) ingsMap.get(ing.insumo_id).cantidad += parseFloat(ing.cantidad);
          else ingsMap.set(ing.insumo_id, { ...ing, cantidad: parseFloat(ing.cantidad) });
        }
        for (const ing of ingsMap.values()) {
          await conn.query(
            'INSERT INTO ficha_ingredientes (catalogo_id, insumo_id, cantidad, notas) VALUES (?, ?, ?, ?)',
            [catalogoId, ing.insumo_id, ing.cantidad, ing.notas || null]
          );
        }
      }

      // Calcular y guardar costo
      const costoItems = await conn.query(
        `SELECT fi.cantidad, i.costo_unitario FROM ficha_ingredientes fi JOIN insumos i ON fi.insumo_id = i.id WHERE fi.catalogo_id = ?`,
        [catalogoId]
      );
      const costo = costoItems[0].reduce((s, i) => s + parseFloat(i.cantidad) * parseFloat(i.costo_unitario), 0);
      await conn.query('UPDATE catalogo SET costo_calculado = ? WHERE id = ?', [costo, catalogoId]);
    });

    phpCatalogSync.syncArreglo({
      id: catalogoIdCreado, nombre, descripcion, imagen_url, precio_venta, categoria, disponible_externo
    }).catch(() => {});

    res.status(201).json({ success: true, message: 'Arreglo creado correctamente' });
  } catch (error) {
    logger.error(`createArreglo: ${error.message}`);
    res.status(500).json({ success: false, message: error.message });
  }
}

async function updateArreglo(req, res) {
  try {
    const { id } = req.params;
    const { nombre, descripcion, imagen_url, precio_venta, categoria, margen_minimo, disponible_externo, activo, ingredientes, codigo } = req.body;

    const existing = await queryOne('SELECT * FROM catalogo WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ success: false, message: 'Arreglo no encontrado' });

    await transaction(async (conn) => {
      await conn.query(
        `UPDATE catalogo SET nombre=?, descripcion=?, imagen_url=?, precio_venta=?, categoria=?, margen_minimo=?, disponible_externo=?, activo=?, codigo=? WHERE id=?`,
        [nombre ?? existing.nombre, descripcion ?? existing.descripcion,
         imagen_url !== undefined ? (imagen_url || null) : existing.imagen_url,
         precio_venta ?? existing.precio_venta, categoria ?? existing.categoria,
         margen_minimo ?? existing.margen_minimo, disponible_externo !== undefined ? (disponible_externo ? 1 : 0) : existing.disponible_externo,
         activo !== undefined ? (activo ? 1 : 0) : existing.activo,
         codigo !== undefined ? (codigo || null) : existing.codigo, id]
      );

      if (ingredientes !== undefined) {
        await conn.query('DELETE FROM ficha_ingredientes WHERE catalogo_id = ?', [id]);
        const ingsMap = new Map();
        for (const ing of ingredientes) {
          if (ingsMap.has(ing.insumo_id)) ingsMap.get(ing.insumo_id).cantidad += parseFloat(ing.cantidad);
          else ingsMap.set(ing.insumo_id, { ...ing, cantidad: parseFloat(ing.cantidad) });
        }
        for (const ing of ingsMap.values()) {
          await conn.query(
            'INSERT INTO ficha_ingredientes (catalogo_id, insumo_id, cantidad, notas) VALUES (?, ?, ?, ?)',
            [id, ing.insumo_id, ing.cantidad, ing.notas || null]
          );
        }
      }

      // Recalcular costo
      const [costoItems] = await conn.query(
        `SELECT fi.cantidad, i.costo_unitario FROM ficha_ingredientes fi JOIN insumos i ON fi.insumo_id = i.id WHERE fi.catalogo_id = ?`,
        [id]
      );
      const costo = costoItems.reduce((s, i) => s + parseFloat(i.cantidad) * parseFloat(i.costo_unitario), 0);
      await conn.query('UPDATE catalogo SET costo_calculado = ? WHERE id = ?', [costo, id]);
    });

    const activoFinal = activo !== undefined ? (activo ? 1 : 0) : existing.activo;
    const disponibleFinal = disponible_externo !== undefined ? !!disponible_externo : !!existing.disponible_externo;
    if (activoFinal === 0) {
      phpCatalogSync.desactivarArreglo(id).catch(() => {});
    } else {
      phpCatalogSync.syncArreglo({
        id,
        nombre: nombre ?? existing.nombre,
        descripcion: descripcion ?? existing.descripcion,
        imagen_url: imagen_url !== undefined ? imagen_url : existing.imagen_url,
        imagen_cambio: imagen_url !== undefined
          && phpCatalogSync.normalizarImagen(imagen_url) !== phpCatalogSync.normalizarImagen(existing.imagen_url),
        nombre_anterior: existing.nombre,
        precio_venta: precio_venta ?? existing.precio_venta,
        categoria: categoria ?? existing.categoria,
        disponible_externo: disponibleFinal,
      }).catch(() => {});
    }

    res.json({ success: true, message: 'Arreglo actualizado' });
  } catch (error) {
    logger.error(`updateArreglo: ${error.message}`);
    res.status(500).json({ success: false, message: error.message });
  }
}

async function deleteArreglo(req, res) {
  try {
    const { id } = req.params;
    await query('UPDATE catalogo SET activo = 0 WHERE id = ?', [id]);
    phpCatalogSync.desactivarArreglo(id).catch(() => {});
    res.json({ success: true, message: 'Arreglo desactivado' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
}

async function recalcularCostos(req, res) {
  try {
    const arreglos = await query('SELECT id, nombre, precio_venta, margen_minimo FROM catalogo WHERE activo = 1');
    const alertas = [];

    for (const arreglo of arreglos) {
      const costo = await calcularCostoArreglo(arreglo.id);
      await query('UPDATE catalogo SET costo_calculado = ? WHERE id = ?', [costo, arreglo.id]);

      const margen = calcularMargen(parseFloat(arreglo.precio_venta), costo);
      if (margen < parseFloat(arreglo.margen_minimo)) {
        alertas.push({
          id: arreglo.id,
          nombre: arreglo.nombre,
          precio_venta: arreglo.precio_venta,
          costo_calculado: costo,
          margen_real: margen,
          margen_minimo: arreglo.margen_minimo
        });
      }
    }

    res.json({ success: true, data: { recalculados: arreglos.length, alertas }, message: `${arreglos.length} costos recalculados` });
  } catch (error) {
    logger.error(`recalcularCostos: ${error.message}`);
    res.status(500).json({ success: false, message: error.message });
  }
}

async function registrarVenta(req, res) {
  try {
    const { catalogo_id, nombre_cliente, canal, precio_venta, notas, ref_externa, fecha_entrega, forma_pago } = req.body;

    const arreglo = await queryOne('SELECT * FROM catalogo WHERE id = ? AND activo = 1', [catalogo_id]);
    if (!arreglo) return res.status(404).json({ success: false, message: 'Arreglo no encontrado' });

    const ingredientes = await query(
      `SELECT fi.*, i.stock_actual, i.nombre as insumo_nombre
       FROM ficha_ingredientes fi JOIN insumos i ON fi.insumo_id = i.id
       WHERE fi.catalogo_id = ?`,
      [catalogo_id]
    );

    // Verificar stock suficiente
    const sinStock = ingredientes.filter(i => parseFloat(i.stock_actual) < parseFloat(i.cantidad));
    if (sinStock.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Stock insuficiente para: ${sinStock.map(i => i.insumo_nombre).join(', ')}`
      });
    }

    const costo_produccion = await calcularCostoArreglo(catalogo_id);

    await transaction(async (conn) => {
      // Registrar venta
      await conn.query(
        `INSERT INTO ventas_floreria (catalogo_id, nombre_arreglo, canal, ref_externa, precio_venta, costo_produccion, notas, nombre_cliente, fecha_entrega, forma_pago)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [catalogo_id, arreglo.nombre, canal || 'mostrador', ref_externa || null,
         precio_venta || arreglo.precio_venta, costo_produccion, notas || null,
         nombre_cliente || null, fecha_entrega || null, forma_pago || 'efectivo']
      );

      // Descontar stock de todos los insumos de la ficha
      for (const ing of ingredientes) {
        const nuevoStock = parseFloat(ing.stock_actual) - parseFloat(ing.cantidad);
        await conn.query('UPDATE insumos SET stock_actual = ? WHERE id = ?', [nuevoStock, ing.insumo_id]);

        // Si llega a 0, marcar disponible_externo=false en catálogos que dependen de este insumo
        if (nuevoStock <= 0) {
          await conn.query(
            `UPDATE catalogo SET disponible_externo = 0
             WHERE id IN (SELECT DISTINCT catalogo_id FROM ficha_ingredientes WHERE insumo_id = ?)`,
            [ing.insumo_id]
          );
        }
      }
    });

    res.status(201).json({ success: true, message: 'Venta registrada correctamente', data: { costo_produccion } });
  } catch (error) {
    logger.error(`registrarVenta: ${error.message}`);
    res.status(500).json({ success: false, message: error.message });
  }
}

async function registrarVentaLote(req, res) {
  try {
    const { items, nombre_cliente, canal, descuento, forma_pago } = req.body;
    // items: [{ catalogo_id, precio_venta, cantidad, notas }]
    if (!items || items.length === 0)
      return res.status(400).json({ success: false, message: 'Sin items' });

    const descPct = Math.max(0, parseFloat(descuento) || 0);

    // Pre-verificar stock de todos los insumos necesarios antes de abrir transacción
    const stockNecesario = {};
    const arreglosMap = {};
    for (const item of items) {
      const arreglo = await queryOne('SELECT * FROM catalogo WHERE id = ? AND activo = 1', [item.catalogo_id]);
      if (!arreglo) return res.status(404).json({ success: false, message: `Arreglo ${item.catalogo_id} no encontrado` });
      arreglosMap[item.catalogo_id] = arreglo;

      const ings = await query(
        `SELECT fi.insumo_id, fi.cantidad, i.stock_actual, i.nombre as insumo_nombre
         FROM ficha_ingredientes fi JOIN insumos i ON fi.insumo_id = i.id
         WHERE fi.catalogo_id = ?`,
        [item.catalogo_id]
      );
      for (const ing of ings) {
        const key = ing.insumo_id;
        stockNecesario[key] = stockNecesario[key] || { nombre: ing.insumo_nombre, stock: parseFloat(ing.stock_actual), necesario: 0 };
        stockNecesario[key].necesario += parseFloat(ing.cantidad) * (parseInt(item.cantidad) || 1);
      }
    }

    const sinStock = Object.values(stockNecesario).filter(s => s.stock < s.necesario);
    if (sinStock.length > 0)
      return res.status(400).json({ success: false, message: `Stock insuficiente para: ${sinStock.map(s => s.nombre).join(', ')}` });

    // Una sola transacción para todos los items — evita deadlock
    await transaction(async (conn) => {
      for (const item of items) {
        const arreglo = arreglosMap[item.catalogo_id];
        const cant = parseInt(item.cantidad) || 1;
        const costo = await calcularCostoArreglo(item.catalogo_id, conn);
        const precioFinal = parseFloat(item.precio_venta || arreglo.precio_venta) * (1 - descPct / 100);

        for (let n = 0; n < cant; n++) {
          await conn.query(
            `INSERT INTO ventas_floreria (catalogo_id, nombre_arreglo, canal, precio_venta, costo_produccion, nombre_cliente, notas, forma_pago)
             VALUES (?,?,?,?,?,?,?,?)`,
            [arreglo.id, arreglo.nombre, canal || 'mostrador', precioFinal, costo,
             nombre_cliente || null, item.notas || null, forma_pago || 'efectivo']
          );
        }

        const ings = await conn.query(
          `SELECT fi.insumo_id, fi.cantidad FROM ficha_ingredientes fi WHERE fi.catalogo_id = ?`,
          [item.catalogo_id]
        ).then(([rows]) => rows);

        for (const ing of ings) {
          const totalDescontar = parseFloat(ing.cantidad) * cant;
          await conn.query(
            'UPDATE insumos SET stock_actual = GREATEST(0, stock_actual - ?) WHERE id = ?',
            [totalDescontar, ing.insumo_id]
          );
          const updated = await conn.query('SELECT stock_actual FROM insumos WHERE id = ?', [ing.insumo_id]).then(([r]) => r[0]);
          if (parseFloat(updated.stock_actual) <= 0) {
            await conn.query(
              `UPDATE catalogo SET disponible_externo = 0 WHERE id IN (SELECT DISTINCT catalogo_id FROM ficha_ingredientes WHERE insumo_id = ?)`,
              [ing.insumo_id]
            );
          }
        }
      }
    });

    logger.info(`registrarVentaLote: ${items.length} arreglo(s) — cliente: ${nombre_cliente || 'mostrador'}`);
    res.status(201).json({ success: true, message: 'Venta registrada correctamente' });
  } catch (error) {
    logger.error(`registrarVentaLote: ${error.message}`);
    res.status(500).json({ success: false, message: error.message });
  }
}

function fmtCantidadPOS(n) {
  const v = parseFloat(n);
  if (Math.abs(v - 1) < 0.01) return '1';
  if (Math.abs(v - 0.5) < 0.01) return '\xBD';
  if (Math.abs(v - 1 / 3) < 0.02) return '⅓';
  return parseFloat(v.toFixed(2)).toString();
}

// Registra TODO el carrito del POS (arreglos + insumos sueltos + mano de obra)
// en una sola transacción — todo se guarda o nada se guarda. Evita que una
// venta parcialmente fallida (por stock insuficiente en una parte del carrito)
// deje componentes ya registrados que se duplican al reintentar.
async function registrarVentaPOS(req, res) {
  try {
    const {
      catalogo_items = [], insumo_items = [], mano_de_obra = 0,
      nombre_cliente, canal, descuento, forma_pago, pagos
    } = req.body;

    if (catalogo_items.length === 0 && insumo_items.length === 0 && parseFloat(mano_de_obra) <= 0) {
      return res.status(400).json({ success: false, message: 'El carrito está vacío' });
    }

    // Nunca permitir descuento negativo — evita que un total editado hacia arriba
    // genere un markup involuntario en los precios registrados.
    const descPct = Math.max(0, parseFloat(descuento) || 0);

    // ── Validar TODO el carrito antes de escribir nada ───────────────────────
    const stockNecesario = {};
    const arreglosMap = {};
    for (const item of catalogo_items) {
      const arreglo = await queryOne('SELECT * FROM catalogo WHERE id = ? AND activo = 1', [item.catalogo_id]);
      if (!arreglo) return res.status(404).json({ success: false, message: `Arreglo ${item.catalogo_id} no encontrado` });
      arreglosMap[item.catalogo_id] = arreglo;

      const ings = await query(
        `SELECT fi.insumo_id, fi.cantidad, i.stock_actual, i.nombre as insumo_nombre
         FROM ficha_ingredientes fi JOIN insumos i ON fi.insumo_id = i.id
         WHERE fi.catalogo_id = ?`,
        [item.catalogo_id]
      );
      for (const ing of ings) {
        const key = ing.insumo_id;
        stockNecesario[key] = stockNecesario[key] || { nombre: ing.insumo_nombre, stock: parseFloat(ing.stock_actual), necesario: 0 };
        stockNecesario[key].necesario += parseFloat(ing.cantidad) * (parseInt(item.cantidad) || 1);
      }
    }

    const insumosMap = {};
    for (const item of insumo_items) {
      const insumo = await queryOne('SELECT * FROM insumos WHERE id = ? AND activo = 1', [item.insumo_id]);
      if (!insumo) return res.status(404).json({ success: false, message: `Insumo ${item.insumo_id} no encontrado` });
      insumosMap[item.insumo_id] = insumo;

      const key = item.insumo_id;
      stockNecesario[key] = stockNecesario[key] || { nombre: insumo.nombre, stock: parseFloat(insumo.stock_actual), necesario: 0 };
      stockNecesario[key].necesario += parseFloat(item.cantidad);
    }

    const sinStock = Object.values(stockNecesario).filter(s => s.stock < s.necesario);
    if (sinStock.length > 0) {
      return res.status(400).json({ success: false, message: `Stock insuficiente para: ${sinStock.map(s => s.nombre).join(', ')}` });
    }

    // ── Pago dividido entre varios métodos (ej: mitad efectivo, mitad tarjeta) ─
    // Si no llega "pagos" se usa forma_pago como un único método (compatibilidad).
    const METODOS_VALIDOS = ['efectivo', 'tarjeta', 'sinpe'];
    let totalEsperado = 0;
    for (const item of catalogo_items) {
      const arreglo = arreglosMap[item.catalogo_id];
      const cant = parseInt(item.cantidad) || 1;
      const precioFinal = parseFloat(item.precio_venta || arreglo.precio_venta) * (1 - descPct / 100);
      totalEsperado += precioFinal * cant;
    }
    for (const item of insumo_items) {
      const cantidad = parseFloat(item.cantidad);
      const precioConDesc = parseFloat(item.precio_unitario) * (1 - descPct / 100);
      totalEsperado += precioConDesc * cantidad;
    }
    totalEsperado += parseFloat(mano_de_obra) || 0;

    const pagosArr = Array.isArray(pagos) && pagos.length > 0
      ? pagos
      : [{ metodo: forma_pago || 'efectivo', monto: totalEsperado }];

    for (const p of pagosArr) {
      if (!METODOS_VALIDOS.includes(p.metodo)) {
        return res.status(400).json({ success: false, message: `Método de pago inválido: ${p.metodo}` });
      }
    }
    const sumaPagos = pagosArr.reduce((s, p) => s + (parseFloat(p.monto) || 0), 0);
    if (Math.abs(sumaPagos - totalEsperado) > 1) {
      return res.status(400).json({
        success: false,
        message: `Los pagos (₡${sumaPagos.toFixed(0)}) no cubren el total de la venta (₡${totalEsperado.toFixed(0)})`
      });
    }

    const esDividido = pagosArr.length > 1;
    const formaPagoFinal = esDividido ? 'mixto' : pagosArr[0].metodo;
    const ventaGrupo = esDividido ? `VG${Date.now()}${Math.random().toString(36).slice(2, 8)}` : null;

    // ── Todo o nada: una sola transacción para el carrito completo ───────────
    await transaction(async (conn) => {
      // Arreglos del catálogo
      for (const item of catalogo_items) {
        const arreglo = arreglosMap[item.catalogo_id];
        const cant = parseInt(item.cantidad) || 1;
        const costo = await calcularCostoArreglo(item.catalogo_id, conn);
        const precioFinal = parseFloat(item.precio_venta || arreglo.precio_venta) * (1 - descPct / 100);

        for (let n = 0; n < cant; n++) {
          await conn.query(
            `INSERT INTO ventas_floreria (catalogo_id, nombre_arreglo, canal, precio_venta, costo_produccion, nombre_cliente, notas, forma_pago, venta_grupo)
             VALUES (?,?,?,?,?,?,?,?,?)`,
            [arreglo.id, arreglo.nombre, canal || 'mostrador', precioFinal, costo, nombre_cliente || null, item.notas || null, formaPagoFinal, ventaGrupo]
          );
        }

        const ings = await conn.query(
          `SELECT fi.insumo_id, fi.cantidad FROM ficha_ingredientes fi WHERE fi.catalogo_id = ?`,
          [item.catalogo_id]
        ).then(([rows]) => rows);

        for (const ing of ings) {
          const totalDescontar = parseFloat(ing.cantidad) * cant;
          await conn.query(
            'UPDATE insumos SET stock_actual = GREATEST(0, stock_actual - ?) WHERE id = ?',
            [totalDescontar, ing.insumo_id]
          );
          const updated = await conn.query('SELECT stock_actual FROM insumos WHERE id = ?', [ing.insumo_id]).then(([r]) => r[0]);
          if (parseFloat(updated.stock_actual) <= 0) {
            await conn.query(
              `UPDATE catalogo SET disponible_externo = 0 WHERE id IN (SELECT DISTINCT catalogo_id FROM ficha_ingredientes WHERE insumo_id = ?)`,
              [ing.insumo_id]
            );
          }
        }
      }

      // Insumos sueltos
      for (const item of insumo_items) {
        const insumo = insumosMap[item.insumo_id];
        const cantidad = parseFloat(item.cantidad);

        await conn.query(
          'UPDATE insumos SET stock_actual = GREATEST(0, stock_actual - ?) WHERE id = ?',
          [cantidad, item.insumo_id]
        );

        const precioConDesc = parseFloat(item.precio_unitario) * (1 - descPct / 100);
        const precioTotal = precioConDesc * cantidad;
        const costoTotal = parseFloat(insumo.costo_unitario) * cantidad;

        await conn.query(
          `INSERT INTO ventas_floreria (catalogo_id, nombre_arreglo, canal, precio_venta, costo_produccion, nombre_cliente, insumo_id, cantidad_insumo, forma_pago, venta_grupo)
           VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            `${insumo.nombre} \xD7${fmtCantidadPOS(cantidad)} ${insumo.unidad}`,
            canal || 'mostrador', precioTotal, costoTotal,
            nombre_cliente || 'Cliente mostrador', item.insumo_id, cantidad, formaPagoFinal, ventaGrupo
          ]
        );
      }

      // Mano de obra — sin fecha explícita: usa CURRENT_TIMESTAMP (hora real de
      // la venta), igual que los arreglos e insumos de este mismo carrito.
      const manoNum = parseFloat(mano_de_obra) || 0;
      if (manoNum > 0) {
        await conn.query(
          `INSERT INTO ventas_floreria (catalogo_id, nombre_arreglo, canal, precio_venta, costo_produccion, nombre_cliente, forma_pago, venta_grupo)
           VALUES (NULL, 'Mano de obra', ?, ?, 0, ?, ?, ?)`,
          [canal || 'mostrador', manoNum, nombre_cliente || 'Cliente mostrador', formaPagoFinal, ventaGrupo]
        );
      }

      // Pago dividido: guarda el desglose real por método para esta venta
      if (esDividido) {
        for (const p of pagosArr) {
          await conn.query(
            `INSERT INTO pagos_venta (venta_grupo, metodo, monto) VALUES (?,?,?)`,
            [ventaGrupo, p.metodo, parseFloat(p.monto) || 0]
          );
        }
      }
    });

    logger.info(`registrarVentaPOS: ${catalogo_items.length} arreglo(s), ${insumo_items.length} insumo(s), mano de obra ₡${mano_de_obra || 0} — cliente: ${nombre_cliente || 'mostrador'}`);
    res.status(201).json({ success: true, message: 'Venta registrada correctamente' });
  } catch (error) {
    logger.error(`registrarVentaPOS: ${error.message}`);
    res.status(500).json({ success: false, message: error.message });
  }
}

async function getVentas(req, res) {
  try {
    const { desde, hasta, canal, forma_pago } = req.query;
    let sql = `
      SELECT v.*, c.nombre as arreglo_nombre
      FROM ventas_floreria v
      LEFT JOIN catalogo c ON v.catalogo_id = c.id
      WHERE 1=1
    `;
    const params = [];
    if (desde) { sql += " AND DATE(CONVERT_TZ(v.fecha, '+00:00', '-06:00')) >= ?"; params.push(desde); }
    if (hasta) { sql += " AND DATE(CONVERT_TZ(v.fecha, '+00:00', '-06:00')) <= ?"; params.push(hasta); }
    if (canal) { sql += ' AND v.canal = ?'; params.push(canal); }
    if (forma_pago) { sql += ' AND v.forma_pago = ?'; params.push(forma_pago); }
    sql += ' ORDER BY v.fecha DESC LIMIT 500';

    const ventas = await query(sql, params);

    // Ventas con pago dividido: traer qué métodos se usaron (ej: "Efectivo + Tarjeta")
    const grupos = [...new Set(ventas.filter(v => v.forma_pago === 'mixto' && v.venta_grupo).map(v => v.venta_grupo))];
    if (grupos.length > 0) {
      const METODO_LABEL = { efectivo: 'Efectivo', tarjeta: 'Tarjeta', sinpe: 'Sinpe' };
      const pagosMixtos = await query(
        `SELECT venta_grupo, metodo FROM pagos_venta WHERE venta_grupo IN (?) GROUP BY venta_grupo, metodo`,
        [grupos]
      );
      const metodosPorGrupo = {};
      for (const p of pagosMixtos) {
        (metodosPorGrupo[p.venta_grupo] = metodosPorGrupo[p.venta_grupo] || []).push(METODO_LABEL[p.metodo] || p.metodo);
      }
      for (const v of ventas) {
        if (v.forma_pago === 'mixto' && metodosPorGrupo[v.venta_grupo]) {
          v.metodos_mixto = metodosPorGrupo[v.venta_grupo].join(' + ');
        }
      }
    }

    res.json({ success: true, data: ventas });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
}

async function getVentaDetalle(req, res) {
  try {
    const { id } = req.params;
    const venta = await queryOne(
      `SELECT v.*, c.nombre as arreglo_nombre
       FROM ventas_floreria v LEFT JOIN catalogo c ON v.catalogo_id = c.id
       WHERE v.id = ?`,
      [id]
    );
    if (!venta) return res.status(404).json({ success: false, message: 'Venta no encontrada' });

    // Si la venta corresponde a un arreglo del catálogo, traer su receta
    let ingredientes = [];
    if (venta.catalogo_id) {
      ingredientes = await query(
        `SELECT fi.cantidad, i.nombre as insumo_nombre, i.unidad, i.costo_unitario,
                (fi.cantidad * i.costo_unitario) as subtotal
         FROM ficha_ingredientes fi JOIN insumos i ON fi.insumo_id = i.id
         WHERE fi.catalogo_id = ?`,
        [venta.catalogo_id]
      );
    }

    // Si la venta viene de un adelanto/saldo de pedido, traer el pedido y sus items
    let pedido = null;
    const match = (venta.notas || '').match(/Pedido #(\d+)/);
    if (match) {
      pedido = await queryOne('SELECT * FROM pedidos WHERE numero = ?', [match[1]]);
      if (pedido) {
        pedido.items = await query('SELECT * FROM pedido_items WHERE pedido_id = ? ORDER BY id', [pedido.id]);
      }
    }

    // Si el pago se dividió entre varios métodos, traer el desglose real
    let pagos = [];
    if (venta.forma_pago === 'mixto' && venta.venta_grupo) {
      pagos = await query('SELECT metodo, monto FROM pagos_venta WHERE venta_grupo = ?', [venta.venta_grupo]);
    }

    res.json({ success: true, data: { ...venta, ingredientes, pedido, pagos } });
  } catch (error) {
    logger.error(`getVentaDetalle: ${error.message}`);
    res.status(500).json({ success: false, message: error.message });
  }
}

const { uploadToHostinger } = require('../utils/uploadHostinger');

async function uploadImagen(req, res) {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No se recibió ninguna imagen' });
    }
    const url = await uploadToHostinger(req.file.buffer, req.file.mimetype, req.file.originalname);
    res.json({ success: true, url });
  } catch (error) {
    logger.error(`uploadImagen: ${error.message}`);
    res.status(500).json({ success: false, message: error.message });
  }
}


async function ventaPersonalizada(req, res) {
  try {
    const { ingredientes, precio_venta, nombre_cliente, canal, notas, guardar_catalogo, nombre_arreglo, categoria, imagen_url, forma_pago } = req.body;

    if (!ingredientes || ingredientes.length === 0)
      return res.status(400).json({ success: false, message: 'Agrega al menos un ingrediente' });
    if (!precio_venta || parseFloat(precio_venta) <= 0)
      return res.status(400).json({ success: false, message: 'El precio de venta es requerido' });

    // Verificar stock de cada ingrediente
    const insumosData = [];
    for (const ing of ingredientes) {
      const insumo = await queryOne('SELECT * FROM insumos WHERE id = ? AND activo = 1', [ing.insumo_id]);
      if (!insumo) return res.status(400).json({ success: false, message: `Insumo no encontrado (id: ${ing.insumo_id})` });
      if (parseFloat(insumo.stock_actual) < parseFloat(ing.cantidad))
        return res.status(400).json({ success: false, message: `Stock insuficiente de ${insumo.nombre}: hay ${insumo.stock_actual} ${insumo.unidad}` });
      insumosData.push({ ...insumo, cantidad_usar: parseFloat(ing.cantidad) });
    }

    const costo_produccion = insumosData.reduce((s, i) => s + i.cantidad_usar * parseFloat(i.costo_unitario), 0);
    const nombreArreglo = (nombre_arreglo || 'Arreglo personalizado').trim();

    await transaction(async (conn) => {
      let catalogo_id = null;

      if (guardar_catalogo) {
        const [result] = await conn.query(
          `INSERT INTO catalogo (nombre, categoria, precio_venta, costo_calculado, margen_minimo, disponible_externo, imagen_url)
           VALUES (?, ?, ?, ?, 30, 1, ?)`,
          [nombreArreglo, categoria || 'General', precio_venta, costo_produccion, imagen_url || null]
        );
        catalogo_id = result.insertId;
        for (const ing of ingredientes) {
          await conn.query('INSERT INTO ficha_ingredientes (catalogo_id, insumo_id, cantidad) VALUES (?,?,?)',
            [catalogo_id, ing.insumo_id, ing.cantidad]);
        }
      }

      await conn.query(
        `INSERT INTO ventas_floreria (catalogo_id, nombre_arreglo, canal, precio_venta, costo_produccion, notas, nombre_cliente, forma_pago)
         VALUES (?,?,?,?,?,?,?,?)`,
        [catalogo_id, nombreArreglo, canal || 'mostrador', precio_venta, costo_produccion, notas || null, nombre_cliente || null, forma_pago || 'efectivo']
      );

      for (const ins of insumosData) {
        await conn.query('UPDATE insumos SET stock_actual = GREATEST(0, stock_actual - ?) WHERE id = ?', [ins.cantidad_usar, ins.id]);
      }
    });

    logger.info(`ventaPersonalizada: ${nombreArreglo} — ₡${precio_venta}${guardar_catalogo ? ' [guardado en catálogo]' : ''}`);
    res.json({
      success: true,
      message: guardar_catalogo ? `Venta registrada y "${nombreArreglo}" guardado en catálogo` : 'Venta registrada',
      data: { costo_produccion, guardado_catalogo: !!guardar_catalogo }
    });
  } catch (error) {
    logger.error(`ventaPersonalizada: ${error.message}`);
    res.status(500).json({ success: false, message: error.message });
  }
}

async function revertirVenta(req, res) {
  try {
    const { id } = req.params;
    const venta = await queryOne('SELECT * FROM ventas_floreria WHERE id = ?', [id]);
    if (!venta) return res.status(404).json({ success: false, message: 'Venta no encontrada' });

    await transaction(async (conn) => {
      if (venta.catalogo_id) {
        const ingredientes = await query(
          'SELECT insumo_id, cantidad FROM ficha_ingredientes WHERE catalogo_id = ?',
          [venta.catalogo_id]
        );
        for (const ing of ingredientes) {
          await conn.query(
            'UPDATE insumos SET stock_actual = stock_actual + ? WHERE id = ?',
            [ing.cantidad, ing.insumo_id]
          );
        }
      } else if (venta.insumo_id) {
        // Venta de insumo suelto (flor/material vendido directo) — restaurar su stock
        await conn.query(
          'UPDATE insumos SET stock_actual = stock_actual + ? WHERE id = ?',
          [venta.cantidad_insumo, venta.insumo_id]
        );
      }
      await conn.query('DELETE FROM ventas_floreria WHERE id = ?', [id]);
    });

    logger.info(`revertirVenta: venta #${id} eliminada — ₡${venta.precio_venta}`);

    // Si la venta era de un día ya cerrado, actualizar ese cierre (fecha en hora de Costa Rica)
    try {
      const fechaCR = new Date(venta.fecha).toLocaleDateString('en-CA', { timeZone: 'America/Costa_Rica' });
      await require('./cierresController').recalcularCierre(fechaCR);
    } catch (e) {
      logger.error(`revertirVenta: no se pudo recalcular el cierre: ${e.message}`);
    }

    res.json({ success: true, message: 'Venta revertida correctamente' });
  } catch (error) {
    logger.error(`revertirVenta: ${error.message}`);
    res.status(500).json({ success: false, message: error.message });
  }
}

async function getDuplicados(req, res) {
  try {
    const duplicados = await query(`
      SELECT c.id, c.nombre, c.precio_venta, c.categoria,
        (SELECT COUNT(*) FROM ficha_ingredientes fi WHERE fi.catalogo_id = c.id) AS total_ingredientes,
        (SELECT c2.id FROM catalogo c2
          WHERE LOWER(c2.nombre) = LOWER(c.nombre)
            AND c2.id != c.id AND c2.activo = 1
            AND (SELECT COUNT(*) FROM ficha_ingredientes fi2 WHERE fi2.catalogo_id = c2.id) > 0
          LIMIT 1) AS id_con_receta
      FROM catalogo c
      WHERE c.activo = 1
      HAVING total_ingredientes = 0 AND id_con_receta IS NOT NULL
      ORDER BY c.nombre
    `);
    res.json({ success: true, data: duplicados, total: duplicados.length });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
}

async function limpiarDuplicados(req, res) {
  try {
    const duplicados = await query(`
      SELECT c.id, c.nombre FROM catalogo c
      WHERE c.activo = 1
        AND (SELECT COUNT(*) FROM ficha_ingredientes fi WHERE fi.catalogo_id = c.id) = 0
        AND EXISTS (
          SELECT 1 FROM catalogo c2
          WHERE LOWER(c2.nombre) = LOWER(c.nombre)
            AND c2.id != c.id AND c2.activo = 1
            AND (SELECT COUNT(*) FROM ficha_ingredientes fi2 WHERE fi2.catalogo_id = c2.id) > 0
        )
    `);
    if (duplicados.length === 0) {
      return res.json({ success: true, eliminados: 0, mensaje: 'No hay duplicados sin receta' });
    }
    const ids = duplicados.map(d => d.id);
    const ph = ids.map(() => '?').join(',');
    // Desligar ventas que referencien estos IDs antes de borrar (FK constraint)
    await query(`UPDATE ventas_floreria SET catalogo_id = NULL WHERE catalogo_id IN (${ph})`, ids);
    await query(`DELETE FROM ficha_ingredientes WHERE catalogo_id IN (${ph})`, ids);
    await query(`DELETE FROM catalogo WHERE id IN (${ph})`, ids);
    logger.info(`limpiarDuplicados: ${ids.length} eliminados — ${duplicados.map(d => d.nombre).join(', ')}`);
    res.json({ success: true, eliminados: ids.length, nombres: duplicados.map(d => d.nombre) });
  } catch (e) {
    logger.error(`limpiarDuplicados: ${e.message}`);
    res.status(500).json({ success: false, message: e.message });
  }
}

async function getCategoriasCatalogo(req, res) {
  try {
    let data = await phpCatalogSync.listarCategorias();
    if (!data) {
      // Sin catálogo PHP configurado: usar las categorías ya registradas en florería
      const rows = await query("SELECT DISTINCT categoria FROM catalogo WHERE categoria IS NOT NULL AND categoria <> '' ORDER BY categoria");
      data = rows.map(r => ({ id: r.categoria, nombre: r.categoria, oculta: false }));
    }
    res.json({ success: true, data });
  } catch (error) {
    logger.error(`getCategoriasCatalogo: ${error.message}`);
    res.status(500).json({ success: false, message: 'No se pudieron cargar las categorías del catálogo' });
  }
}

async function importarDesdePhp(req, res) {
  try {
    const resultado = await phpCatalogSync.importarDesdePhp();
    res.json({ success: true, ...resultado, message: `${resultado.importados} arreglo(s) importado(s) desde el catálogo PHP` });
  } catch (error) {
    logger.error(`importarDesdePhp: ${error.message}`);
    res.status(500).json({ success: false, message: error.message });
  }
}

// Corrige ventas de hoy que quedaron con un markup involuntario (precio_venta > precio del catálogo).
// Ocurre cuando descuento negativo fue enviado desde el POS con total editado hacia arriba.
// Se puede correr múltiples veces de forma segura — solo actúa cuando precio_venta > precio_catalogo.
async function fixMarkupVentasHoy(req, res) {
  const esHttp = req && res; // puede llamarse como función interna O como endpoint HTTP
  try {
    const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Costa_Rica' });

    // Primero: mostrar qué se va a corregir
    const afectadas = await query(`
      SELECT vf.id, vf.nombre_arreglo, vf.precio_venta as precio_guardado, c.precio_venta as precio_catalogo
      FROM ventas_floreria vf
      JOIN catalogo c ON vf.catalogo_id = c.id
      WHERE DATE(CONVERT_TZ(vf.fecha, '+00:00', '-06:00')) = ?
        AND vf.precio_venta > c.precio_venta * 1.005
    `, [hoy]);

    const result = await query(`
      UPDATE ventas_floreria vf
      JOIN catalogo c ON vf.catalogo_id = c.id
      SET vf.precio_venta = c.precio_venta
      WHERE DATE(CONVERT_TZ(vf.fecha, '+00:00', '-06:00')) = ?
        AND vf.precio_venta > c.precio_venta * 1.005
    `, [hoy]);

    const msg = result.affectedRows > 0
      ? `${result.affectedRows} ventas corregidas`
      : 'Sin ventas con markup — nada que corregir';
    logger.info(`fixMarkupVentasHoy: ${msg}`);

    if (esHttp) res.json({ success: true, corregidas: result.affectedRows, detalle: afectadas, mensaje: msg });
  } catch (e) {
    logger.warn(`fixMarkupVentasHoy: ${e.message}`);
    if (esHttp) res.status(500).json({ success: false, message: e.message });
  }
}

async function migrarImagenesCloudinary(req, res) {
  const CLOUDINARY_PREFIX = 'https://res.cloudinary.com';
  const resultados = { ok: 0, errores: [] };

  async function migrarFila(tabla, id, urlCloudinary) {
    try {
      const resp = await fetch(urlCloudinary, { redirect: 'follow' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status} descargando imagen`);
      const contentType = resp.headers.get('content-type') || 'image/jpeg';
      const buffer = Buffer.from(await resp.arrayBuffer());

      const ext = contentType.includes('png') ? 'png' : contentType.includes('webp') ? 'webp' : 'jpg';
      const filename = `migrado_${tabla}_${id}.${ext}`;
      const nuevaUrl = await uploadToHostinger(buffer, contentType, filename);

      await query(`UPDATE ${tabla} SET imagen_url = ? WHERE id = ?`, [nuevaUrl, id]);
      resultados.ok++;
      logger.info(`migrarImagenes: ${tabla}#${id} → ${nuevaUrl}`);
    } catch (err) {
      resultados.errores.push({ tabla, id, error: err.message });
      logger.error(`migrarImagenes: ${tabla}#${id} → ${err.message}`);
    }
  }

  try {
    const arreglos = await query(`SELECT id, imagen_url FROM catalogo WHERE imagen_url LIKE '${CLOUDINARY_PREFIX}%'`);
    const insumos  = await query(`SELECT id, imagen_url FROM insumos  WHERE imagen_url LIKE '${CLOUDINARY_PREFIX}%'`);

    logger.info(`migrarImagenes: ${arreglos.length} arreglos + ${insumos.length} insumos en Cloudinary`);

    for (const row of arreglos) await migrarFila('catalogo', row.id, row.imagen_url);
    for (const row of insumos)  await migrarFila('insumos',  row.id, row.imagen_url);

    res.json({
      success: true,
      migradas: resultados.ok,
      errores: resultados.errores,
      mensaje: `${resultados.ok} imagen(es) migradas a Hostinger${resultados.errores.length ? `, ${resultados.errores.length} con error` : ''}`,
    });
  } catch (error) {
    logger.error(`migrarImagenesCloudinary: ${error.message}`);
    res.status(500).json({ success: false, message: error.message });
  }
}

module.exports = { ensureCodigo, ensureCanalPedido, ensureFormaPago, ensurePagoMixto, fixMarkupVentasHoy, getCatalogo, getArregloConFicha, createArreglo, updateArreglo, deleteArreglo, recalcularCostos, registrarVenta, registrarVentaLote, registrarVentaPOS, getVentas, getVentaDetalle, uploadImagen, ventaPersonalizada, revertirVenta, importarDesdePhp, getCategoriasCatalogo, getDuplicados, limpiarDuplicados, migrarImagenesCloudinary };
