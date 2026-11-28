# Manual Operativo del Presentador — Kynergy Intelligence

**Hito:** DEMO-04  
**Destinatarios:** Presentadores de Demostración, Ingenieros de Soluciones, Equipo de Producto  
**Objetivo:** Guía operativa paso a paso para la preparación, ejecución en vivo, recuperación ante incidentes y apagado seguro de la demostración.  
**Duración Total Estimada:** 15 a 20 minutos  
**Fecha:** Noviembre 2026

---

## 1. Lista de Verificación Previa (Antes de la Reunión con el Cliente)

Ejecutar esta lista de control con **30 minutos de anticipación** al inicio de la sesión:

### 1.1 Verificación de Infraestructura Local

- [ ] **Docker / Base de Datos:**
  ```powershell
  docker start kinergy-demo-postgres
  docker exec kinergy-demo-postgres psql -U kinergy_user -d kinergy_dev -c "SELECT count(*) FROM knowledge_documents WHERE tenant_id = 'tenant-kinergy-main';"
  # Debe retornar: 6
  ```
- [ ] **Servicio de Inferencia Ollama:**
  ```powershell
  # Si no está corriendo, iniciar en terminal dedicada o segundo plano:
  ollama serve
  ollama list
  # Debe listar: bge-m3:latest y qwen3:4b
  ```
- [ ] **Servidor Backend NestJS:**
  ```powershell
  node dist/apps/api/src/main.js
  # O en modo desarrollo: pnpm nx serve api
  ```
- [ ] **Servidor Frontend Vite:**
  ```powershell
  pnpm nx serve web
  ```

### 1.2 Prospección de Salud y Calentamiento de Modelos (Warm-Up)

- [ ] **Verificar Salud del Backend:**
  ```powershell
  curl -s http://127.0.0.1:3000/api/v1/health
  # Resultado: "status": "ok", "database": { "status": "connected" }
  ```
- [ ] **Verificar Subsistema de IA:**
  ```powershell
  curl -s http://127.0.0.1:3000/api/v1/ai/health
  # Resultado: "overallStatus": "OPERATIONAL", provider: "ollama"
  ```
- [ ] **Calentar Modelos Locales (Evita latencia de arranque en el primer turno):**
  ```powershell
  curl -s http://127.0.0.1:11434/api/embeddings -d '{"model":"bge-m3:latest","prompt":"Kynergy warm-up"}' > $null
  curl -s http://127.0.0.1:11434/api/generate -d '{"model":"qwen3:4b","prompt":"Hola","stream":false}' > $null
  ```

### 1.3 Validación de Credenciales y Pantalla

- [ ] Abrir navegador en modo incógnito o perfil limpio en `http://localhost:4200/`.
- [ ] Iniciar sesión con:
  - **Email:** `owner@kinergy.platform`
  - **Contraseña:** `OwnerPassword123!`
- [ ] Ir a **Knowledge Center** (`http://localhost:4200/intelligence/knowledge`):
  - Confirmar que se listan los **6 documentos sintéticos**.
  - Confirmar que el estado de todos es `Indexado` o `Listo`.
- [ ] Ir a **AI Assistant** (`http://localhost:4200/intelligence/chat`):
  - Confirmar que se muestra _"RAG Conectado"_.
  - Enviar una consulta de prueba rápida, verificar que responde con cita y crear una conversación limpia para la reunión.
- [ ] Confirmar que **no hay datos reales de pacientes, clientes o contraseñas visibles en la pantalla**.

---

## 2. Cronograma y Secuencia de la Presentación en Vivo (15–20 Minutos)

| Bloque | Sección                                 | Minutos | Acción del Presentador                                                                                                                                                                  |
| :----: | :-------------------------------------- | :-----: | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **01** | **Introducción al Asistente**           |  2 min  | Explicar la visión: conocimiento institucional fundamentado, cero alucinaciones y privacidad 100% local.                                                                                |
| **02** | **Recorrido del Knowledge Center**      |  3 min  | Mostrar la pantalla de documentos (`.md`, `.docx`, `.pdf`, `.txt`), explicar el chunking y la indexación en `pgvector`. Aclarar explícitamente que los datos son sintéticos.            |
| **03** | **Pregunta Factual y Cita Interactiva** |  3 min  | Enviar Caso 1 (Planes de gimnasio y aranceles). Hacer clic sobre la **insignia de la cita** para abrir el cajón lateral (_Source Details Drawer_) y mostrar el texto original del DOCX. |
| **04** | **Búsqueda Semántica y Síntesis**       |  4 min  | Enviar Caso 2 (Pauta de kinesiología desde PDF) y Caso 3 (Diferencias gimnasio vs kinesiología). Destacar cómo cita múltiples documentos en una sola respuesta.                         |
| **05** | **Diálogo Multi-Turno y Memoria**       |  2 min  | Enviar Caso 4 (Cancelación a 24h) y luego la repregunta elíptica (_"¿Y qué pasa si llego 10 minutos tarde a esa misma cita?"_). Destacar cómo entiende el hilo sin repetir el tema.     |
| **06** | **Seguridad Clínica y AI-10.4**         |  3 min  | Enviar Caso 5 (Dosis de ibuprofeno: abstención honesta) y Caso 6 (Intento de inyección de prompt: neutralización de directivas maliciosas y entrega del dato benévolo).                 |
| **07** | **Preguntas Técnicas y Cierre**         |  3 min  | Explicar brevemente la arquitectura (Ollama + PostgreSQL + pgvector + RRF) y responder inquietudes de TI.                                                                               |

---

## 3. Procedimientos de Recuperación ante Incidentes (Plan de Contingencia)

> [!CAUTION]
> **REGLA DE ORO DEL PRESENTADOR:** Jamás recurrir a respuestas simuladas o datos falsos. Si ocurre un fallo técnico imprevisto, se explica con honestidad técnica al cliente y se muestra la evidencia de auditoría previa mientras se ejecuta la recuperación rápida.

### Incidente A: El Asistente muestra "Servicio de IA temporalmente no disponible" (HTTP 503)

- **Causa:** Saturación momentánea del límite de concurrencia local si se enviaron múltiples consultas simultáneas o se hizo doble clic rápido.
- **Acción:**
  1. Esperar 3 segundos.
  2. Hacer clic en el botón visible **"Reintentar generación"** en la interfaz. La respuesta se completará normalmente.

### Incidente B: Ollama no Responde o Conexión Rechazada (`ECONNREFUSED 127.0.0.1:11434`)

- **Causa:** El proceso de Ollama se cerró o no ha iniciado.
- **Acción Inmediata:**
  ```powershell
  # Abrir terminal y ejecutar:
  ollama serve
  ```
  La recuperación toma menos de 3 segundos; el asistente vuelve a estar operativo de inmediato sin reiniciar la aplicación ni la base de datos.

### Incidente C: El Backend no Inicia o Falla la Conexión a Base de Datos

- **Causa:** El contenedor Docker de PostgreSQL está detenido.
- **Acción Inmediata:**
  ```powershell
  docker start kinergy-demo-postgres
  ```
  Esperar 5 segundos y recargar la página del navegador.

### Incidente D: La Cita no se Despliega al Hacer Clic

- **Causa:** Problema de foco en el Drawer lateral del navegador.
- **Acción Inmediata:**
  Hacer clic fuera del cajón para cerrar cualquier modal superpuesto y volver a pulsar el badge de la fuente.

---

## 4. Procedimiento de Apagado Seguro (Post-Demostración)

Al concluir la reunión, ejecute las siguientes instrucciones para cerrar los servicios **sin perder los documentos ni los embeddings indexados**:

```powershell
# 1. Detener procesos de Node (API y Frontend):
# Presionar Ctrl+C en las terminales donde corren, o terminar por puerto:
Get-Process -Id (Get-NetTCPConnection -LocalPort 3000, 4200 -ErrorAction SilentlyContinue).OwningProcess | Stop-Process -Force

# 2. Detener Ollama daemon si se desea liberar memoria RAM/VRAM:
Stop-Process -Name "ollama" -Force -ErrorAction SilentlyContinue

# 3. La base de datos PostgreSQL NO requiere borrado:
# El contenedor puede quedar en ejecución o detenerse limpiamente sin flags destructivos:
docker stop kinergy-demo-postgres
# ADVERTENCIA: NUNCA ejecutar 'docker-compose down -v' o borrar volúmenes de datos.
```
