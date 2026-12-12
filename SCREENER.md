# Screener semanal · instalación

1. Copia `scripts/generate-screener.mjs` y `public/data/universe/` en la raíz del proyecto, respetando las rutas. No borres el Top 50 anterior.
2. Sustituye el contenido del workflow semanal anterior por `.github/workflows/weekly-screener.yml`. Deja un único workflow semanal. No cambies `package.json` ni el lockfile.
3. Con Node 22, prueba `npm run screener:weekly -- --universe-only` (consulta Wikipedia y guarda las listas válidas, sin Yahoo). Para validar solo las copias locales: `npm run screener:weekly -- --offline --universe-only`. La opción `--offline` afecta únicamente a Wikipedia.
4. Opcional en Bash: `SCREENER_LIMIT=5 npm run screener:weekly` prueba Yahoo con cinco símbolos. Inspecciona `scoredCount` en `screener-test.json`; no publiques ese archivo.
5. Sube los archivos y ejecuta el workflow manualmente. El commit requiere permiso de escritura en la rama. Si el repositorio es privado conviene cambiar el contacto de SCREENER_USER_AGENT por una URL pública de contacto.

## Interpretación

`indexInfo` registra el origen efectivo (`fallback: true` indica copia local), el número de símbolos y la fecha de descarga. La antigüedad máxima de 30 días se aplica a la descarga, no a la composición oficial. Una descarga nueva no garantiza que el contenido sea reciente. La página del Russell consultada el 12/12/2026 declara datos de septiembre de 2026. Las listas no sustituyen una fuente oficial. Los límites de tamaño y el mínimo del 90 % de cobertura son controles configurados en el código, no garantías de exactitud. Las cotizaciones con menos de 220 cierres conservan la puntuación técnica neutral original. Los fallos de descarga de gráficos se cuentan en `chartFailures`.

## Procedencia de las copias iniciales

Datos de los colaboradores de Wikipedia, extraídos el 12/12/2026. Selección de nombres y símbolos, sin notas y con puntos normalizados a guiones. Atribución, historial y licencia de las listas adaptadas: [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).

- [S&P 500](https://en.wikipedia.org/wiki/List_of_S%26P_500_companies) · [historial](https://en.wikipedia.org/w/index.php?title=List_of_S%26P_500_companies&action=history)
- [Nasdaq 100](https://en.wikipedia.org/wiki/List_of_NASDAQ-100_companies) · [historial](https://en.wikipedia.org/w/index.php?title=List_of_NASDAQ-100_companies&action=history)
- [Russell 1000](https://en.wikipedia.org/wiki/List_of_Russell_1000_companies) · [historial](https://en.wikipedia.org/w/index.php?title=List_of_Russell_1000_companies&action=history)
