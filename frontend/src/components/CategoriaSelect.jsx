import React, { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import api from '../utils/api';

const limpiar = (t) => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();

// Select con las categorías del catálogo público (almacaribeña.es).
// Si el arreglo trae una categoría que ya no existe ahí, obliga a elegir una válida:
// guardar un nombre distinto crearía una categoría nueva en el catálogo.
export default function CategoriaSelect({ value, onChange, className = 'input' }) {
  const { data: categorias, isLoading, isError, refetch } = useQuery({
    queryKey: ['categorias-catalogo'],
    queryFn: () => api.get('/catalogo/categorias').then(r => r.data.data),
    staleTime: 30 * 1000,
  });

  const coincide = (categorias || []).find(c => limpiar(c.nombre) === limpiar(value));

  // Usar siempre el nombre exacto del catálogo (mayúsculas, espacios, emojis)
  useEffect(() => {
    if (coincide && coincide.nombre !== value) onChange(coincide.nombre);
  }, [coincide?.nombre, value]);

  if (isLoading) {
    return <select className={className} disabled><option>Cargando categorías...</option></select>;
  }

  if (isError) {
    return (
      <>
        <select className={className} required value={value || ''} onChange={e => onChange(e.target.value)}>
          {value ? <option value={value}>{value}</option> : <option value="">Sin categorías</option>}
        </select>
        <p className="text-xs text-red-400 mt-1">
          No se pudieron cargar las categorías.{' '}
          <button type="button" className="underline" onClick={() => refetch()}>Reintentar</button>
        </p>
      </>
    );
  }

  return (
    <>
      <select className={className} required value={coincide?.nombre || ''} onChange={e => onChange(e.target.value)}>
        <option value="" disabled>Elige una categoría...</option>
        {categorias.map(c => (
          <option key={c.id} value={c.nombre}>{c.nombre}{c.oculta ? ' (oculta en el catálogo)' : ''}</option>
        ))}
      </select>
      {value && !coincide && (
        <p className="text-xs text-yellow-400 mt-1">"{value}" no existe en el catálogo. Elige una de la lista.</p>
      )}
    </>
  );
}
