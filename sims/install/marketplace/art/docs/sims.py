# The 25 simulators: (sim id, simulator title, protocol, group, package listing slug or None, courses / notes)
SIMS = [
    # group, sim id, title, protocol, slug, used in
    ('Process and food', 'opcua-food-plant', 'Fluid-milk dairy', 'OPC UA', 'opc-ua-food-plant', 'Bootcamp 1, 4, 11; MES course'),
    ('Process and food', 'enip-cheese', 'Cheese make room', 'EtherNet/IP', 'cheese-plant', 'Bootcamp 8'),
    ('Process and food', 'modbus-distillery', 'Bourbon distillery', 'Modbus TCP', 'distillery', ''),
    ('Process and food', 'ecoat-line', 'E-coat paint line', 'OPC UA', 'e-coat-line', ''),
    ('Process and food', 'omron-nx', 'Omron flow wrapper', 'OPC UA, Modbus TCP', 'omron-flow-wrapper', ''),
    ('Process and food', 'i3x-packaging', 'Bottling and packaging line', 'CESMII i3X', 'i3x-packaging-line', ''),
    ('Discrete and MES', 'opcua-mes', 'On-premise MES', 'OPC UA', 'opc-ua-mes', 'Bootcamp 2, 7, 9'),
    ('Discrete and MES', 'opcua-aerospace', 'Aerostructures plant', 'OPC UA', 'aerospace-plant', ''),
    ('Discrete and MES', 'coil-line', 'Steel coil processing', 'OPC UA', 'coil-line', ''),
    ('Discrete and MES', 'mtconnect-cnc', 'CNC machines', 'MTConnect', 'mtconnect-cncs', ''),
    ('Discrete and MES', 'modbus-fanuc-robot', 'FANUC robot controller', 'Modbus TCP', 'fanuc-robot-modbus-tcp', ''),
    ('Discrete and MES', 'openprotocol-torque', 'Torque station', 'Open Protocol', 'torque-station-open-protocol', ''),
    ('Discrete and MES', 'mqtt-auto-plant', 'Vehicle assembly plant', 'MQTT, Sparkplug B', 'auto-assembly-plant', ''),
    ('Controllers and messaging', 'enip-logix', 'Allen-Bradley ControlLogix', 'EtherNet/IP', 'controllogix-ethernet-ip', 'Bootcamp 5; MES course'),
    ('Controllers and messaging', 's7-siemens', 'Siemens S7 CPUs', 'S7comm, OPC UA', 'siemens-s7-opc-ua', 'MES course'),
    ('Controllers and messaging', 'mqtt-factory', 'MQTT factory (10 devices)', 'MQTT, Sparkplug B', 'mqtt-factory', 'Bootcamp 6'),
    ('Controllers and messaging', 'mqtt-amr-fleet', 'AMR fleet', 'VDA 5050, REST', 'amr-fleet', ''),
    ('Facilities and energy', 'bms-building', 'Building management', 'Modbus TCP, OPC UA', 'building-management', ''),
    ('Facilities and energy', 'ai-datacenter', 'AI data center pod', 'Modbus TCP, OPC UA', 'ai-data-center', ''),
    ('Facilities and energy', 'modbus-energy', 'Energy meters and drive', 'Modbus TCP', 'energy-meters-drive', ''),
    ('Business systems and labels', 'historian', 'Plant historian (InfluxDB)', 'REST', None, 'Bootcamp 4'),
    ('Business systems and labels', 'sap-ecc', 'SAP ECC 6.0', 'BAPI, RFC over SOAP', None, ''),
    ('Business systems and labels', 'sap-s4hana', 'SAP S/4HANA', 'OData V2', None, 'Bootcamp 3, 11; MES course'),
    ('Business systems and labels', 'zpl-printer', 'ZPL label printer', 'Raw TCP 9100', None, 'Bootcamp 1'),
    ('Business systems and labels', 'sap-odata-mock', 'SAP Gateway OData', 'OData V2', None, ''),
]
# packages not on the marketplace yet: status text
PENDING = {
    'historian': ('wip', 'In progress', 'Flows to read history and write values'),
    'sap-ecc': ('wip', 'In progress', 'BAPI flows: orders, confirmations, stock, goods receipt'),
    'sap-s4hana': ('wip', 'In progress', 'OData flows: orders, confirmations, goods movements, EWM tasks'),
    'zpl-printer': ('wip', 'In progress', 'Label printing from Fuuz'),
    'sap-odata-mock': ('no', 'None yet', 'Use your own flows against its OData service'),
}
