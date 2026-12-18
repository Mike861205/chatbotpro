# Inicio y periodo del checador

En **Reloj checador → Configurar → Reglas de cálculo → Inicio y periodo de seguimiento**:

1. Activa **Contar asistencia desde una fecha**.
2. Elige la fecha de inicio o pulsa **Empezar mañana**. El atajo usa la fecha local del negocio.
3. Selecciona el periodo de referencia: **Semanal**, **Quincenal** o **Mensual**. Si eliges semanal, define también qué día empieza la semana.
4. Elige el cierre: **Día 30** o **Último día del mes**.
5. En **Jornada por periodo**, elige el **Prorrateo al iniciar a mitad del periodo**. Si usas la base semanal, define los días laborables de referencia (por ejemplo, 6).
6. Pulsa **Guardar reglas**.

La fecha es inclusiva. Antes de ella los días aparecen como **Antes del inicio** y no suman faltas, retardos, horas trabajadas ni metas por completar. Las entradas, salidas y horas registradas permanecen visibles en el detalle como **Solo consulta**, sin incorporarse a los totales ni al progreso. Al desactivar el interruptor vuelven a incluirse los días anteriores.

El tablero, los filtros iniciales de asistencia y nómina y el avance mostrado al empleado usan el periodo elegido para el negocio. Se puede consultar otro rango con los filtros habituales.

## Quincenas cerradas y día 31

- Primera quincena: del **1 al 15**.
- Con cierre **Día 30**, la segunda quincena va del **16 al 30** y el mes del **1 al 30**. En febrero ambos cierran el **28 o 29**, según el año.
- El **31** conserva sus checadas y horas registradas para consulta. No aporta horas a las metas quincenal y mensual, no agrega meta ni genera faltas para esas mediciones. Un filtro de hoy o personalizado permite consultar sus registros. El desglose indica las horas registradas que quedan fuera de la meta.
- La medición **semanal** conserva los siete días reales de la semana, incluido un día 31; su meta semanal no cambia.
- El cierre **Último día del mes** conserva la regla de calendario completo (28, 29, 30 o 31) para los negocios que lo utilicen.

La meta completa de horas por quincena es la que se configure en **Jornada por periodo**, independientemente de cuántos días tenga esa quincena. Si el seguimiento empieza a mitad del periodo, la primera meta se prorratea por los días laborables que quedan según el horario. Sin horario se usan días calendario.

Los días sueltos y rangos personalizados mantienen la proporción del periodo de referencia configurado. Consultar sólo los días posteriores al arranque conserva la misma meta que consultar el periodo completo con esos días iniciales excluidos.

Por ejemplo, con cierre al 30, periodo **16–30 de diciembre de 2026** y fecha de inicio **18 de diciembre de 2026**, los días 16 y 17 quedan fuera del seguimiento. Desde el 18 aplican las reglas normales de asistencia y la meta se ajusta a los días laborables restantes de esa quincena.

## Base configurable para el arranque parcial

Cada tenant puede elegir dos reglas:

- **Meta del periodo ÷ días laborables del periodo**: conserva la proporción calendario. Por ejemplo, **92 h × 11 ÷ 13 = 77 h 51 min**.
- **Horas semanales ÷ días de referencia semanal**: el primer periodo, cuando la fecha de inicio cae después de su primer día, usa **horas semanales ÷ divisor semanal × días laborables restantes**. Con **46 h**, divisor **6**, inicio **18/12/2026**, descanso **lunes** y cierre **16–30**, quedan **11 días laborables**: **46 ÷ 6 × 11 = 84 h 20 min**. Son **84.3333 horas decimales**, no 84 h 33 min. La base exacta diaria es **7 h 40 min**; se redondea al minuto al terminar la suma, sin truncar a 7.66 horas por día.

El divisor semanal admite de 1 a 7 días y no cambia el descanso individual. La meta inicial se limita a la meta del periodo completo si la multiplicación la supera. El desglose de cada empleado muestra la base que se aplicó y si intervino ese límite. Las incidencias sin horas trabajadas también se excluyen de la meta.

La base semanal sólo modifica el arranque parcial. Un periodo completo conserva **46 h semanales, 92 h quincenales y 184 h mensuales** cuando ésas son las metas configuradas, aunque una quincena tenga tres fechas de descanso. Los periodos posteriores no heredan la reducción del arranque. Un filtro personalizado o diario dentro del periodo inicial conserva la misma base que su periodo de referencia; las fechas anteriores al inicio y el 31 excluido no agregan meta.

## Acumulación de horas reales

El avance suma todos los minutos efectivamente registrados durante el periodo, sin recortar cada día a la base diaria de la meta. Por ejemplo, **8 h 30 min** un día y **6 h** otro acumulan **14 h 30 min**. Una salida anticipada puede conservar su aviso de horario, pero no resta una segunda vez minutos al avance: éste ya usa la duración real de la checada. Las pausas registradas se excluyen del tiempo trabajado.

**Extra sobre la jornada** en Asistencia compara ese total acumulado con la meta del periodo. El pago de tiempo extra y los descuentos de nómina siguen sus propias reglas configuradas; elegir otra base de prorrateo no los cambia.

## Descanso distinto por empleado

En **Empleados → Editar → Descanso semanal del empleado**, elige lunes, martes, miércoles, jueves, viernes, sábado o domingo y guarda. Ese día será su único descanso semanal y sustituirá los descansos de la plantilla para esa persona. Las horas de entrada, salida y comida permanecen en el horario compartido; no necesitas duplicarlo para cada descanso.

La opción **Usar los descansos del horario** conserva la configuración anterior de la plantilla. Los empleados existentes comienzan en esa opción. La asignación individual se usa en faltas, retardos, horas esperadas, metas, nómina y avisos del kiosco. Un descanso sin checadas no genera falta; trabajar ese día respeta las reglas de tiempo extra configuradas.

Se cuentan los descansos por sus fechas reales: una semana completa tiene uno y una quincena suele tener dos, pero un rango de 15 días puede contener tres repeticiones del mismo día. No se fuerza un descuento ficticio de dos descansos si el empleado tiene tres fechas reales de descanso. La meta completa configurada no cambia por esa distribución.

El interruptor **El descanso trabajado es tiempo extra** regula el tratamiento de horas trabajadas en un descanso ya asignado; no crea descansos. La pantalla advierte cuando un empleado tiene los siete días como laborables. Las metas configuradas son referencias del negocio y no sustituyen la revisión de las horas semanales efectivamente programadas.

La regla también evita descuentos por faltas anteriores al arranque en las nóminas que se calculen después. Las nóminas ya guardadas conservan sus importes. La configuración se guarda de forma independiente para cada negocio.

## Vista de empleados en caja

Los enlaces de caja muestran una tarjeta por empleado asignado a esa sucursal, incluido el personal rotativo autorizado. Se pueden consultar todos o seleccionar uno. Cada tarjeta contiene únicamente su progreso individual y una tabla de **fecha, entrada, salida, retardo y horas del día**. Sólo aparecen días con registros; un turno sin salida se identifica como **En turno**. Las horas se muestran en la hora local del negocio.

Las checadas anteriores al inicio del seguimiento también se muestran como **Solo consulta**, con sus horas registradas, aunque el progreso permanezca en cero. La misma etiqueta identifica el día 31 cuando queda fuera de la medición por el cierre al 30. Registrar una checada fuera del horario no la oculta: desde la fecha de inicio se evalúa con las reglas habituales de horario y asistencia.

La consulta no combina las metas de varios empleados en un total de sucursal. No muestra el desglose **Cómo se calcula**, reglas de prorrateo, descansos, incidencias, faltas, sueldos ni avisos sobre descuentos. El botón **Actualizar** y los filtros vuelven a consultar las checadas y el progreso de cada persona.

La restricción se aplica en el servidor: la respuesta de caja sólo incluye los campos de la vista básica. Cambiar `branch_id` o pedir un empleado no asignado a la sucursal de la caja no permite obtener sus registros. El personal interno con permiso de checador también recibe la consulta básica; las rutas de reglas y administración se reservan a la cuenta administradora del tenant, incluido el acceso delegado desde SuperAdmin.

El kiosco conserva la identificación y el registro de checadas. Su avance también se entrega sin fórmulas, divisores, metas semanales internas ni reglas de descuento. El interruptor **Mostrar el avance al personal** sigue controlando si se presenta el progreso.

Identificarse no registra por sí solo otra entrada o salida: hay que confirmar el movimiento disponible. Cuando la jornada ya tiene su entrada y salida, el kiosco muestra ambas horas y aclara **No se registró una nueva checada**. Su reloj y las horas de confirmación usan la misma zona horaria configurada para el negocio, aunque el equipo tenga otra.
