# Empleados con varias sucursales

En **Reloj checador → Empleados → Nuevo empleado / Editar**:

1. Selecciona su **Sucursal principal**. Se conserva para agrupar nómina y productividad.
2. Marca las **Sucursales adicionales para checar** cuando el empleado rota. Para personal fijo, deja las adicionales sin marcar.
3. Guarda el empleado. Su número, NIP y gafete QR funcionan en las ligas autorizadas. La biometría conserva su registro por equipo y debe darse de alta en cada liga donde se utilice.

En **Configurar**, asigna una sucursal a cada liga y activa **Sólo empleados asignados a la sucursal** para restringirla al personal autorizado. Una liga general sin sucursal, o con esta restricción desactivada, conserva su acceso general.

Cada checada guarda la sucursal de la liga utilizada. En capturas manuales se puede elegir entre las sucursales asignadas al empleado. Los registros previos conservan su sucursal histórica.

El filtro de asistencia incluye al personal asignado a la sucursal y calcula su jornada completa, incluso si la entrada y la salida se registran en sucursales diferentes. La nómina por sucursal agrupa por la sucursal principal e incluye las horas de rotación; no genera un sueldo adicional por cada asignación. La regla de una entrada y una salida por jornada sigue aplicando entre todas las sucursales.

La tabla de sucursales adicionales se crea con la migración habitual al arrancar el servidor. Las asignaciones principales existentes siguen funcionando sin recapturarlas. Las nuevas asignaciones se validan contra las sucursales activas del negocio y se guardan junto con el empleado en una transacción.
