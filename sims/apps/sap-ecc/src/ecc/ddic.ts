/*
 * The simulator's data dictionary: the transparent tables it persists and the RFC structures its
 * function modules exchange. Written from general ECC 6.0 knowledge (field names, types and lengths
 * as an integrator sees them through RFC); nothing here is copied from SAP documentation, and the
 * field lists are deliberately the subset an MES integration touches, not the full SAP tables.
 *
 * A field is 'NAME TYPE LEN[.DEC] Text':
 *   C char (right-trimmed on the way out, like node-rfc)   N numeric text (zero-padded)
 *   D date YYYYMMDD ('00000000' initial)                    T time HHMMSS ('000000' initial)
 *   P packed decimal, LEN digits incl. DEC decimals (a string on the way out, like node-rfc's bcd)
 *   I 4-byte integer                                        X raw (hex text)
 * Tables list their key fields first; `key` says how many.
 */

export type AbapType = 'C' | 'N' | 'D' | 'T' | 'P' | 'I' | 'X';
export interface Field { readonly name: string; readonly type: AbapType; readonly len: number; readonly dec: number; readonly text: string }
/* an internal value: C N D T X as strings, P I as numbers */
export type Value = string | number;
/* a row of any table or structure */
export type Row = Readonly<Record<string, Value>>;

/* the row type of a spec, read from the spec text itself: P and I fields are numbers, the rest strings */
type TrimStart<S extends string> = S extends ` ${infer R}` ? TrimStart<R> : S;
type Lines<S extends string, Acc extends string = never> = S extends `${infer L}\n${infer R}` ? Lines<R, Acc | TrimStart<L>> : Acc | TrimStart<S>;
export type RowOf<Spec extends string> = {
  [L in Lines<Spec> as L extends `${infer N} ${string}` ? N : never]: L extends `${string} ${infer T} ${string}` ? (T extends 'P' | 'I' ? number : string) : never
};

const parse = (spec: string): Field[] => spec.trim().split('\n').map(l => l.trim()).filter(Boolean).map(l => {
  const m = /^(\S+)\s+([CNDTPIX])\s+(\d+)(?:\.(\d+))?\s*(.*)$/.exec(l);
  if (!m) { throw new Error('bad ddic line: ' + l); }
  const [, name = '', type, len = '0', dec, text] = m;
  return { name, type: type as AbapType, len: +len, dec: dec ? +dec : 0, text: text || name };
});

/* output length in RFC_READ_TABLE (characters in DATA-WA): sign and decimal point for packed */
export const outLen = (f: Field): number => (f.type === 'P' ? f.len + 1 + (f.dec ? 1 : 0) : f.type === 'I' ? 11 : f.type === 'D' ? 8 : f.type === 'T' ? 6 : f.len);

/* a table: key fields first (`key` of them); `row` only carries the row type */
export interface TableDef<R extends Row = Row> { readonly key: number; readonly text: string; readonly fields: readonly Field[]; readonly row?: R }
const T = <const Spec extends string>(key: number, text: string, spec: Spec): TableDef<RowOf<Spec>> => ({ key, text, fields: parse(spec) });

/* ── transparent tables ───────────────────────────────────────────────────────────────────── */
export const TABLES = {
  T001W: T(1, 'Plants', `
    WERKS C 4 Plant
    NAME1 C 30 Name
    BWKEY C 4 Valuation area
    ORT01 C 25 City
    REGIO C 3 Region
    LAND1 C 3 Country`),
  T001L: T(2, 'Storage locations', `
    WERKS C 4 Plant
    LGORT C 4 Storage location
    LGOBE C 16 Description`),
  T003O: T(1, 'Order types', `
    AUART C 4 Order type
    AUTYP N 2 Order category
    TXT C 40 Description`),
  T156T: T(1, 'Movement types', `
    BWART C 3 Movement type
    SHKZG C 1 Debit/credit (S receipt, H issue)
    BTEXT C 20 Text`),
  TJ02T: T(2, 'System status texts', `
    ISTAT C 5 Status
    SPRAS C 1 Language
    TXT04 C 4 Status (short)
    TXT30 C 30 Text`),
  MARA: T(1, 'General material data', `
    MATNR C 18 Material
    ERSDA D 8 Created on
    ERNAM C 12 Created by
    LAEDA D 8 Last change
    AENAM C 12 Changed by
    LVORM C 1 Deletion flag
    MTART C 4 Material type
    MBRSH C 1 Industry sector
    MATKL C 9 Material group
    BISMT C 18 Old material number
    MEINS C 3 Base unit of measure
    BRGEW P 13.3 Gross weight
    NTGEW P 13.3 Net weight
    GEWEI C 3 Weight unit`),
  MAKT: T(2, 'Material descriptions', `
    MATNR C 18 Material
    SPRAS C 1 Language
    MAKTX C 40 Description`),
  MARC: T(2, 'Plant data for material', `
    MATNR C 18 Material
    WERKS C 4 Plant
    LVORM C 1 Deletion flag
    MMSTA C 2 Plant-specific material status
    EKGRP C 3 Purchasing group
    DISMM C 2 MRP type
    DISPO C 3 MRP controller
    BESKZ C 1 Procurement type
    SOBSL C 2 Special procurement
    PLIFZ P 3 Planned delivery time (days)
    DZEIT P 3 In-house production time (days)
    WEBAZ P 3 GR processing time (days)
    FEVOR C 3 Production scheduler
    SFCPF C 6 Production scheduling profile
    LGPRO C 4 Issue storage location
    LGFSB C 4 Storage location for external procurement
    RGEKZ C 1 Backflush
    EISBE P 13.3 Safety stock
    MINBE P 13.3 Reorder point`),
  MBEW: T(3, 'Material valuation', `
    MATNR C 18 Material
    BWKEY C 4 Valuation area
    BWTAR C 10 Valuation type
    VPRSV C 1 Price control
    VERPR P 11.2 Moving price
    STPRS P 11.2 Standard price
    PEINH P 5 Price unit
    BKLAS C 4 Valuation class
    WAERS C 5 Currency`),
  MARD: T(3, 'Storage location stock', `
    MATNR C 18 Material
    WERKS C 4 Plant
    LGORT C 4 Storage location
    LVORM C 1 Deletion flag
    LABST P 13.3 Unrestricted stock
    UMLME P 13.3 Stock in transfer
    INSME P 13.3 Quality inspection stock
    SPEME P 13.3 Blocked stock
    LGPBE C 10 Storage bin`),
  MAST: T(4, 'Material to BOM link', `
    MATNR C 18 Material
    WERKS C 4 Plant
    STLAN C 1 BOM usage
    STLAL C 2 Alternative BOM
    STLNR C 8 Bill of material`),
  STKO: T(3, 'BOM header', `
    STLTY C 1 BOM category
    STLNR C 8 Bill of material
    STLAL C 2 Alternative BOM
    STKOZ N 8 Counter
    DATUV D 8 Valid from
    LOEKZ C 1 Deletion flag
    BMENG P 13.3 Base quantity
    BMEIN C 3 Base unit
    STLST N 2 BOM status
    STKTX C 40 Alternative text
    ANDAT D 8 Created on
    ANNAM C 12 Created by`),
  STPO: T(3, 'BOM item', `
    STLTY C 1 BOM category
    STLNR C 8 Bill of material
    STLKN N 8 Node number
    STPOZ N 8 Counter
    DATUV D 8 Valid from
    LKENZ C 1 Deletion flag
    POSTP C 1 Item category
    POSNR C 4 Item number
    IDNRK C 18 Component
    MENGE P 13.3 Component quantity
    MEINS C 3 Component unit
    FMENG C 1 Fixed quantity
    AUSCH P 5.2 Component scrap (%)
    SANKA C 1 Costing relevant
    RGEKZ C 1 Backflush
    LGORT C 4 Issue storage location
    POTX1 C 40 Item text`),
  CRHD: T(2, 'Work center header', `
    OBJTY C 2 Object type
    OBJID N 8 Object ID
    ARBPL C 8 Work center
    WERKS C 4 Plant
    VERWE C 4 Work center category
    VERAN C 3 Person responsible
    PLANV C 3 Task list usage
    STEUS C 4 Default control key
    LVORM C 1 Deletion flag`),
  CRTX: T(3, 'Work center texts', `
    OBJTY C 2 Object type
    OBJID N 8 Object ID
    SPRAS C 1 Language
    KTEXT C 40 Description`),
  MAPL: T(5, 'Material to routing link', `
    MATNR C 18 Material
    WERKS C 4 Plant
    PLNTY C 1 Task list type
    PLNNR C 8 Group
    PLNAL C 2 Group counter
    LOEKZ C 1 Deletion flag`),
  PLKO: T(3, 'Routing header', `
    PLNTY C 1 Task list type
    PLNNR C 8 Group
    PLNAL C 2 Group counter
    ZAEHL N 8 Counter
    DATUV D 8 Valid from
    WERKS C 4 Plant
    VERWE C 3 Usage
    STATU C 3 Status
    LOSVN P 13.3 Lot size from
    LOSBS P 13.3 Lot size to
    PLNME C 3 Unit
    KTEXT C 40 Description`),
  PLPO: T(3, 'Routing operation', `
    PLNTY C 1 Task list type
    PLNNR C 8 Group
    PLNKN N 8 Node
    PLNAL C 2 Group counter
    VORNR C 4 Operation
    STEUS C 4 Control key
    ARBID N 8 Work center object ID
    WERKS C 4 Plant
    LTXA1 C 40 Operation text
    BMSCH P 13.3 Base quantity
    MEINH C 3 Unit
    VGW01 P 9.3 Setup time
    VGE01 C 3 Unit (setup)
    VGW02 P 9.3 Machine time
    VGE02 C 3 Unit (machine)
    VGW03 P 9.3 Labour time
    VGE03 C 3 Unit (labour)`),
  AUFK: T(1, 'Order master data', `
    AUFNR C 12 Order
    AUART C 4 Order type
    AUTYP N 2 Order category
    ERNAM C 12 Created by
    ERDAT D 8 Created on
    AENAM C 12 Changed by
    AEDAT D 8 Changed on
    KTEXT C 40 Description
    WERKS C 4 Plant
    OBJNR C 22 Object number
    LOEKZ C 1 Deletion flag
    IDAT2 D 8 Technical completion date`),
  AFKO: T(1, 'Order header (PP)', `
    AUFNR C 12 Order
    GSTRP D 8 Basic start date
    GSUZP T 6 Basic start time
    GLTRP D 8 Basic finish date
    GLUZP T 6 Basic finish time
    GSTRS D 8 Scheduled start
    GSUZS T 6 Scheduled start time
    GLTRS D 8 Scheduled finish
    GLUZS T 6 Scheduled finish time
    FTRMI D 8 Actual release date
    GSTRI D 8 Actual start date
    GETRI D 8 Confirmed finish date
    GAMNG P 13.3 Total order quantity
    GASMG P 13.3 Scrap quantity
    GMEIN C 3 Unit
    IGMNG P 13.3 Confirmed yield
    IASMG P 13.3 Confirmed scrap
    PLNBEZ C 18 Material
    PLNTY C 1 Task list type
    PLNNR C 8 Routing group
    PLNAL C 2 Group counter
    STLNR C 8 Bill of material
    STLAL C 2 Alternative BOM
    AUFPL N 10 Routing number of operations
    RSNUM N 10 Reservation
    DISPO C 3 MRP controller
    FEVOR C 3 Production scheduler
    APRIO C 1 Priority`),
  AFPO: T(2, 'Order item', `
    AUFNR C 12 Order
    POSNR N 4 Item
    MATNR C 18 Material
    PSMNG P 13.3 Order item quantity
    PSAMG P 13.3 Scrap quantity
    WEMNG P 13.3 Goods received
    MEINS C 3 Unit
    DWERK C 4 Plant
    LGORT C 4 Storage location
    DAUAT C 4 Order type
    WEPOS C 1 Goods receipt
    ELIKZ C 1 Delivery completed
    KDAUF C 10 Sales order
    KDPOS N 6 Sales order item
    LTRMI D 8 Actual delivery date
    DGLTP D 8 Planned finish`),
  AFVC: T(2, 'Order operation', `
    AUFPL N 10 Routing number of operations
    APLZL N 8 Counter
    VORNR C 4 Operation
    STEUS C 4 Control key
    ARBID N 8 Work center object ID
    WERKS C 4 Plant
    LTXA1 C 40 Operation text
    RUECK N 10 Confirmation
    RMZHL N 8 Last confirmation counter
    OBJNR C 22 Object number
    AUFNR C 12 Order`),
  AFVV: T(2, 'Order operation quantities and dates', `
    AUFPL N 10 Routing number of operations
    APLZL N 8 Counter
    MGVRG P 13.3 Operation quantity
    MEINH C 3 Unit
    BMSCH P 13.3 Base quantity
    VGW01 P 9.3 Setup time
    VGE01 C 3 Unit (setup)
    VGW02 P 9.3 Machine time
    VGE02 C 3 Unit (machine)
    VGW03 P 9.3 Labour time
    VGE03 C 3 Unit (labour)
    LMNGA P 13.3 Confirmed yield
    XMNGA P 13.3 Confirmed scrap
    RMNGA P 13.3 Confirmed rework
    ISM01 P 13.3 Actual setup
    ISM02 P 13.3 Actual machine
    ISM03 P 13.3 Actual labour
    FSAVD D 8 Earliest start
    FSEDD D 8 Earliest finish
    ISDD D 8 Actual start
    IEDD D 8 Actual finish`),
  RESB: T(2, 'Reservation item (order components)', `
    RSNUM N 10 Reservation
    RSPOS N 4 Item
    RSART C 1 Record type
    XLOEK C 1 Deleted
    KZEAR C 1 Final issue
    MATNR C 18 Material
    WERKS C 4 Plant
    LGORT C 4 Storage location
    BDTER D 8 Requirement date
    BDMNG P 13.3 Requirement quantity
    ENMNG P 13.3 Quantity withdrawn
    MEINS C 3 Unit
    AUFNR C 12 Order
    AUFPL N 10 Routing number of operations
    APLZL N 8 Operation counter
    VORNR C 4 Operation
    POSNR C 4 BOM item
    BWART C 3 Movement type
    RGEKZ C 1 Backflush`),
  JEST: T(2, 'Object status', `
    OBJNR C 22 Object number
    STAT C 5 Status
    INACT C 1 Inactive`),
  AFRU: T(2, 'Order confirmations', `
    RUECK N 10 Confirmation
    RMZHL N 8 Counter
    ERSDA D 8 Entered on
    ERZET T 6 Entered at
    ERNAM C 12 Entered by
    BUDAT D 8 Posting date
    AUFNR C 12 Order
    AUFPL N 10 Routing number of operations
    APLZL N 8 Operation counter
    VORNR C 4 Operation
    ARBID N 8 Work center object ID
    WERKS C 4 Plant
    LMNGA P 13.3 Yield
    XMNGA P 13.3 Scrap
    RMNGA P 13.3 Rework
    MEINH C 3 Unit
    AUERU C 1 Final confirmation
    AUSOR C 1 Clear open reservations
    ISM01 P 13.3 Setup
    ILE01 C 3 Unit (setup)
    ISM02 P 13.3 Machine
    ILE02 C 3 Unit (machine)
    ISM03 P 13.3 Labour
    ILE03 C 3 Unit (labour)
    ISDD D 8 Execution start date
    ISDZ T 6 Execution start time
    IEDD D 8 Execution finish date
    IEDZ T 6 Execution finish time
    GRUND C 4 Variance reason
    LTXA1 C 40 Confirmation text
    STOKZ C 1 Reversed
    STZHL N 8 Counter of cancelled confirmation
    WABLNR C 10 Material document of the goods movements
    MJAHR N 4 Material document year`),
  AFFW: T(2, 'Failed goods movements (postprocessing)', `
    WEBLNR N 10 Document
    WEBLPOS N 4 Item
    MATNR C 18 Material
    WERKS C 4 Plant
    LGORT C 4 Storage location
    BWART C 3 Movement type
    ERFMG P 13.3 Quantity
    ERFME C 3 Unit
    AUFNR C 12 Order
    RSNUM N 10 Reservation
    RSPOS N 4 Reservation item
    RUECK N 10 Confirmation
    RMZHL N 8 Confirmation counter
    MSGID C 20 Message class
    MSGNO N 3 Message number
    MSGV1 C 50 Variable 1
    MSGV2 C 50 Variable 2
    MSGV3 C 50 Variable 3
    MSGV4 C 50 Variable 4
    ERSDA D 8 Created on`),
  MKPF: T(2, 'Material document header', `
    MBLNR C 10 Material document
    MJAHR N 4 Year
    VGART C 2 Transaction type
    BLART C 2 Document type
    BLDAT D 8 Document date
    BUDAT D 8 Posting date
    CPUDT D 8 Entered on
    CPUTM T 6 Entered at
    USNAM C 12 User
    XBLNR C 16 Reference
    BKTXT C 25 Header text`),
  MSEG: T(3, 'Material document item', `
    MBLNR C 10 Material document
    MJAHR N 4 Year
    ZEILE N 4 Item
    BWART C 3 Movement type
    MATNR C 18 Material
    WERKS C 4 Plant
    LGORT C 4 Storage location
    CHARG C 10 Batch
    SHKZG C 1 Debit/credit
    MENGE P 13.3 Quantity
    MEINS C 3 Unit
    ERFMG P 13.3 Quantity in entry unit
    ERFME C 3 Entry unit
    DMBTR P 13.2 Amount
    WAERS C 5 Currency
    AUFNR C 12 Order
    RSNUM N 10 Reservation
    RSPOS N 4 Reservation item
    KZBEW C 1 Movement indicator
    ELIKZ C 1 Delivery completed
    KOSTL C 10 Cost center
    KDAUF C 10 Sales order
    KDPOS N 6 Sales order item
    UMWRK C 4 Receiving plant
    UMLGO C 4 Receiving storage location
    SMBLN C 10 Reversed document
    SJAHR N 4 Reversed document year
    SMBLP N 4 Reversed document item
    SGTXT C 50 Item text`),
  KNA1: T(1, 'Customer master', `
    KUNNR C 10 Customer
    NAME1 C 35 Name
    ORT01 C 35 City
    REGIO C 3 Region
    LAND1 C 3 Country`),
  VBAK: T(1, 'Sales document header', `
    VBELN C 10 Sales document
    ERDAT D 8 Created on
    ERZET T 6 Created at
    ERNAM C 12 Created by
    AUDAT D 8 Document date
    VBTYP C 1 Document category
    AUART C 4 Sales document type
    VKORG C 4 Sales organization
    VTWEG C 2 Distribution channel
    SPART C 2 Division
    KUNNR C 10 Sold-to party
    BSTNK C 20 Customer purchase order
    VDATU D 8 Requested delivery date
    NETWR P 15.2 Net value
    WAERK C 5 Currency`),
  VBAP: T(2, 'Sales document item', `
    VBELN C 10 Sales document
    POSNR N 6 Item
    MATNR C 18 Material
    ARKTX C 40 Description
    PSTYV C 4 Item category
    ABGRU C 2 Reason for rejection
    KWMENG P 15.3 Order quantity
    VRKME C 3 Sales unit
    NETPR P 11.2 Net price
    NETWR P 15.2 Net value
    WAERK C 5 Currency
    WERKS C 4 Plant
    LGORT C 4 Storage location
    ERDAT D 8 Created on`),
  VBUK: T(1, 'Sales document status', `
    VBELN C 10 Sales document
    GBSTK C 1 Overall status
    LFSTK C 1 Delivery status
    LFGSK C 1 Overall delivery status`),
  NRIV: T(4, 'Number range intervals', `
    OBJECT C 10 Number range object
    SUBOBJECT C 6 Subobject
    NRRANGENR C 2 Interval
    TOYEAR N 4 To year
    FROMNUMBER C 20 From number
    TONUMBER C 20 To number
    NRLEVEL C 20 Current number
    EXTERNIND C 1 External`)
};

/* ── RFC structures ───────────────────────────────────────────────────────────────────────── */
/* a structure: its fields (an array) carrying the row type */
export type StructDef<R extends Row = Row> = readonly Field[] & { readonly row?: R };
const S = <const Spec extends string>(spec: Spec): StructDef<RowOf<Spec>> => parse(spec) as StructDef<RowOf<Spec>>;

export const STRUCTS = {
  BAPIRET2: S(`
    TYPE C 1 Message type
    ID C 20 Message class
    NUMBER N 3 Message number
    MESSAGE C 220 Message text
    LOG_NO C 20 Application log number
    LOG_MSG_NO N 6 Application log message
    MESSAGE_V1 C 50 Variable 1
    MESSAGE_V2 C 50 Variable 2
    MESSAGE_V3 C 50 Variable 3
    MESSAGE_V4 C 50 Variable 4
    PARAMETER C 32 Parameter
    ROW I 10 Row
    FIELD C 30 Field
    SYSTEM C 10 Logical system`),
  BAPIRET1: S(`
    TYPE C 1 Message type
    ID C 20 Message class
    NUMBER N 3 Message number
    MESSAGE C 220 Message text
    LOG_NO C 20 Application log number
    LOG_MSG_NO N 6 Application log message
    MESSAGE_V1 C 50 Variable 1
    MESSAGE_V2 C 50 Variable 2
    MESSAGE_V3 C 50 Variable 3
    MESSAGE_V4 C 50 Variable 4`),
  BAPIRETURN: S(`
    TYPE C 1 Message type
    CODE C 5 Message code
    MESSAGE C 220 Message text
    LOG_NO C 20 Application log number
    LOG_MSG_NO N 6 Application log message
    MESSAGE_V1 C 50 Variable 1
    MESSAGE_V2 C 50 Variable 2
    MESSAGE_V3 C 50 Variable 3
    MESSAGE_V4 C 50 Variable 4`),
  BAPIRETURN1: S(`
    TYPE C 1 Message type
    ID C 20 Message class
    NUMBER N 3 Message number
    MESSAGE C 220 Message text
    LOG_NO C 20 Application log number
    LOG_MSG_NO N 6 Application log message
    MESSAGE_V1 C 50 Variable 1
    MESSAGE_V2 C 50 Variable 2
    MESSAGE_V3 C 50 Variable 3
    MESSAGE_V4 C 50 Variable 4`),
  RFCSI: S(`
    RFCPROTO C 3 RFC protocol
    RFCCHARTYP C 4 Character set
    RFCINTTYP C 3 Integer format
    RFCFLOTYP C 3 Float format
    RFCDEST C 32 Destination
    RFCHOST C 8 Host
    RFCSYSID C 8 System ID
    RFCDATABS C 8 Database
    RFCDBHOST C 32 Database host
    RFCDBSYS C 10 Database system
    RFCSAPRL C 4 SAP release
    RFCMACH C 5 Machine ID
    RFCOPSYS C 10 Operating system
    RFCTZONE C 6 Time zone offset (s)
    RFCDAYST C 1 Daylight saving
    RFCIPADDR C 15 IP address
    RFCKERNRL C 4 Kernel release
    RFCHOST2 C 32 Host (long)
    RFCSI_RESV C 12 Reserved
    RFCIPV6ADDR C 45 IPv6 address`),
  TAB512: S(`
    WA C 512 Data row`),
  RFC_DB_OPT: S(`
    TEXT C 72 Selection line`),
  RFC_DB_FLD: S(`
    FIELDNAME C 30 Field
    OFFSET N 6 Offset
    LENGTH N 6 Length
    TYPE C 1 ABAP type
    FIELDTEXT C 60 Field text`),
  /* material */
  BAPIMATDOA: S(`
    MATL_TYPE C 4 Material type
    IND_SECTOR C 1 Industry sector
    MATL_GROUP C 9 Material group
    OLD_MAT_NO C 18 Old material number
    BASE_UOM C 3 Base unit
    BASE_UOM_ISO C 3 Base unit ISO
    MATL_DESC C 40 Description
    CREATED_ON D 8 Created on
    CREATED_BY C 12 Created by
    LAST_CHNGE D 8 Last change
    CHANGED_BY C 12 Changed by
    DEL_FLAG C 1 Deletion flag
    NET_WEIGHT P 13.3 Net weight
    GROSS_WT P 13.3 Gross weight
    UNIT_OF_WT C 3 Weight unit
    UNIT_OF_WT_ISO C 3 Weight unit ISO`),
  BAPIMATDOC: S(`
    PLANT C 4 Plant
    DEL_FLAG C 1 Deletion flag
    PUR_GROUP C 3 Purchasing group
    MRP_TYPE C 2 MRP type
    MRP_CTRLER C 3 MRP controller
    PLND_DELRY P 3 Planned delivery time
    GR_PR_TIME P 3 GR processing time
    PROC_TYPE C 1 Procurement type
    SPPROCTYPE C 2 Special procurement
    INHSEPRODT P 3 In-house production time
    PRODUCTION_SCHEDULER C 3 Production scheduler
    PRODPROF C 6 Production scheduling profile
    ISS_ST_LOC C 4 Issue storage location
    SLOC_EXPRC C 4 Storage location for external procurement
    BACKFLUSH C 1 Backflush
    SAFETY_STK P 13.3 Safety stock
    REORDER_PT P 13.3 Reorder point
    PLANT_STATUS C 2 Plant-specific status`),
  BAPIMATDOBEW: S(`
    VAL_AREA C 4 Valuation area
    VAL_TYPE C 10 Valuation type
    PRICE_CTRL C 1 Price control
    MOVING_PR P 11.2 Moving price
    STD_PRICE P 11.2 Standard price
    PRICE_UNIT P 5 Price unit
    VAL_CLASS C 4 Valuation class
    CURRENCY C 5 Currency`),
  BAPIMATRAM: S(`
    SIGN C 1 Sign
    OPTION C 2 Option
    MATNR_LOW C 18 Material from
    MATNR_HIGH C 18 Material to`),
  BAPIMATRAW: S(`
    SIGN C 1 Sign
    OPTION C 2 Option
    PLANT_LOW C 4 Plant from
    PLANT_HIGH C 4 Plant to`),
  BAPIMATRAT: S(`
    SIGN C 1 Sign
    OPTION C 2 Option
    MATL_TYPE_LOW C 4 Material type from
    MATL_TYPE_HIGH C 4 Material type to`),
  BAPIMATRAS: S(`
    SIGN C 1 Sign
    OPTION C 2 Option
    DESCR_LOW C 40 Description from
    DESCR_HIGH C 40 Description to`),
  BAPIMATLST: S(`
    MATERIAL C 18 Material
    MATL_DESC C 40 Description`),
  /* BOM */
  STKO_API02: S(`
    BOM_USAGE C 1 BOM usage
    ALT_BOM C 2 Alternative BOM
    BOM_NO C 8 Bill of material
    BASE_QUAN C 18 Base quantity (formatted)
    BASE_UNIT C 3 Base unit
    BOM_STATUS C 2 BOM status
    ALT_TEXT C 40 Alternative text
    VALID_FROM C 10 Valid from (formatted)
    CREATED_ON C 10 Created on (formatted)
    CREATED_BY C 12 Created by
    DELETE_IND C 1 Deletion flag`),
  STPO_API02: S(`
    ITEM_NODE N 8 Node
    ITEM_COUNT N 8 Counter
    VALID_FROM C 10 Valid from (formatted)
    ITEM_CATEG C 1 Item category
    ITEM_NO C 4 Item number
    COMPONENT C 18 Component
    COMP_QTY C 18 Component quantity (formatted)
    COMP_UNIT C 3 Unit
    FIXED_QTY C 1 Fixed quantity
    COMP_SCRAP C 7 Component scrap % (formatted)
    REL_COST C 1 Costing relevant
    BACKFLUSH C 1 Backflush
    ISSUE_LOC C 4 Issue storage location
    ITEM_TEXT1 C 40 Item text
    DELETE_IND C 1 Deletion flag`),
  STPOX: S(`
    STUFE I 10 Level
    WEGXX I 10 Path
    TTIDX I 10 Material index (MATCAT)
    VWEGX I 10 Parent path
    POSNR C 4 Item number
    POSTP C 1 Item category
    IDNRK C 18 Component
    OJTXP C 40 Component description
    MNGKO P 15.3 Component quantity (exploded)
    MENGE P 13.3 Quantity per base
    MEINS C 3 Unit
    MMEIN C 3 Base unit of component
    STLNR C 8 Bill of material
    STLAL C 2 Alternative BOM
    STLKN N 8 Node
    WERKS C 4 Plant
    MTART C 4 Material type
    BESKZ C 1 Procurement type
    SOBSL C 2 Special procurement
    XTLNR C 8 Component's own BOM
    LGPRO C 4 Issue storage location
    RGEKZ C 1 Backflush
    FMENG C 1 Fixed quantity
    AUSCH P 5.2 Component scrap %`),
  CSTMAT: S(`
    MATNR C 18 Material
    WERKS C 4 Plant
    STLAN C 1 BOM usage
    STLNR C 8 Bill of material
    STLAL C 2 Alternative BOM
    MAKTX C 40 Description
    BMENG P 13.3 Base quantity
    BMEIN C 3 Base unit
    EMENG P 13.3 Required quantity
    MTART C 4 Material type`),
  CSCMAT: S(`
    INDEX I 10 Index
    MATNR C 18 Material
    MAKTX C 40 Description
    STLNR C 8 Bill of material
    STLAL C 2 Alternative BOM`),
  /* production orders */
  BAPI_PP_ORDER_OBJECTS: S(`
    HEADER C 1 Header
    POSITIONS C 1 Items
    SEQUENCES C 1 Sequences
    OPERATIONS C 1 Operations
    COMPONENTS C 1 Components
    PROD_REL_TOOLS C 1 Production resources/tools
    TRIGGER_POINTS C 1 Trigger points
    SUBOPERATIONS C 1 Sub-operations`),
  BAPI_ORDER_HEADER1: S(`
    ORDER_NUMBER C 12 Order
    PRODUCTION_PLANT C 4 Plant
    MRP_CONTROLLER C 3 MRP controller
    PRODUCTION_SCHEDULER C 3 Production scheduler
    MATERIAL C 18 Material
    MATERIAL_TEXT C 40 Material description
    ORDER_TYPE C 4 Order type
    PRIORITY C 1 Priority
    ROUTING_NO N 10 Routing number of operations
    RESERVATION_NUMBER N 10 Reservation
    START_DATE D 8 Basic start date
    START_TIME T 6 Basic start time
    FINISH_DATE D 8 Basic finish date
    FINISH_TIME T 6 Basic finish time
    PRODUCTION_START_DATE D 8 Scheduled start
    PRODUCTION_START_TIME T 6 Scheduled start time
    PRODUCTION_FINISH_DATE D 8 Scheduled finish
    PRODUCTION_FINISH_TIME T 6 Scheduled finish time
    ACTUAL_RELEASE_DATE D 8 Actual release
    ACTUAL_START_DATE D 8 Actual start
    ACTUAL_FINISH_DATE D 8 Confirmed finish
    TARGET_QUANTITY P 13.3 Order quantity
    SCRAP P 13.3 Scrap
    CONFIRMED_QUANTITY P 13.3 Confirmed yield
    CONFIRMED_SCRAP P 13.3 Confirmed scrap
    DELIVERED_QUANTITY P 13.3 Goods received
    UNIT C 3 Unit
    UNIT_ISO C 3 Unit ISO
    ENTERED_BY C 12 Created by
    ENTER_DATE D 8 Created on
    DELETION_FLAG C 1 Deletion flag
    SYSTEM_STATUS C 40 System status
    SALES_ORDER C 10 Sales order
    SALES_ORDER_ITEM N 6 Sales order item
    COLLECTIVE_ORDER C 1 Collective order
    INT_OBJ_NO C 22 Object number`),
  BAPI_ORDER_ITEM: S(`
    ORDER_NUMBER C 12 Order
    ORDER_ITEM_NUMBER N 4 Item
    MATERIAL C 18 Material
    MATERIAL_TEXT C 40 Description
    QUANTITY P 13.3 Order item quantity
    SCRAP P 13.3 Scrap
    DELIVERED_QUANTITY P 13.3 Goods received
    BASE_UNIT C 3 Unit
    BASE_UNIT_ISO C 3 Unit ISO
    PLANT C 4 Plant
    STORAGE_LOCATION C 4 Storage location
    DELIVERY_COMPL C 1 Delivery completed
    SALES_ORDER C 10 Sales order
    SALES_ORDER_ITEM N 6 Sales order item
    FINISH_DATE D 8 Planned finish`),
  BAPI_ORDER_SEQUENCE: S(`
    ROUTING_NO N 10 Routing number of operations
    COUNTER N 8 Counter
    SEQUENCE_NO C 6 Sequence
    SEQUENCE_CATEGORY C 1 Category
    TEXT C 40 Description`),
  BAPI_ORDER_OPERATION1: S(`
    ROUTING_NO N 10 Routing number of operations
    COUNTER N 8 Counter
    SEQUENCE_NO C 6 Sequence
    OPERATION_NUMBER C 4 Operation
    CONTROL_KEY C 4 Control key
    WORK_CENTER C 8 Work center
    PLANT C 4 Plant
    DESCRIPTION C 40 Operation text
    QUANTITY P 13.3 Operation quantity
    UNIT C 3 Unit
    BASE_QUANTITY P 13.3 Base quantity
    STANDARD_VALUE_01 P 9.3 Setup
    STANDARD_VALUE_01_UNIT C 3 Unit
    STANDARD_VALUE_02 P 9.3 Machine
    STANDARD_VALUE_02_UNIT C 3 Unit
    STANDARD_VALUE_03 P 9.3 Labour
    STANDARD_VALUE_03_UNIT C 3 Unit
    CONFIRMED_YIELD P 13.3 Confirmed yield
    CONFIRMED_SCRAP P 13.3 Confirmed scrap
    CONFIRMED_REWORK P 13.3 Confirmed rework
    EARL_SCHED_START_DATE D 8 Earliest start
    EARL_SCHED_FINISH_DATE D 8 Earliest finish
    ACTUAL_START_DATE D 8 Actual start
    ACTUAL_FINISH_DATE D 8 Actual finish
    CONF_NO N 10 Confirmation
    CONF_CNT N 8 Last confirmation counter
    SYSTEM_STATUS C 40 System status`),
  BAPI_ORDER_COMPONENT: S(`
    RESERVATION_NUMBER N 10 Reservation
    RESERVATION_ITEM N 4 Item
    RESERVATION_TYPE C 1 Record type
    DELETION_INDICATOR C 1 Deleted
    MATERIAL C 18 Material
    MATERIAL_DESCRIPTION C 40 Description
    PLANT C 4 Plant
    STORAGE_LOCATION C 4 Storage location
    REQ_DATE D 8 Requirement date
    REQ_QUAN P 13.3 Requirement quantity
    WITHDRAWN_QUANTITY P 13.3 Withdrawn
    BASE_UOM C 3 Unit
    BASE_UOM_ISO C 3 Unit ISO
    ITEM_NUMBER C 4 BOM item
    OPERATION C 4 Operation
    ROUTING_NO N 10 Routing number of operations
    MOVEMENT_TYPE C 3 Movement type
    BACKFLUSH C 1 Backflush
    FINAL_ISSUE C 1 Final issue
    ORDER_NUMBER C 12 Order`),
  BAPI_ORDER_PROD_REL_TOOLS: S(`
    ROUTING_NO N 10 Routing number of operations
    COUNTER N 8 Counter
    ITEM_NUMBER C 4 Item
    PRT_NUMBER C 18 PRT`),
  BAPI_ORDER_TRIGGER_POINT: S(`
    ROUTING_NO N 10 Routing number of operations
    COUNTER N 8 Counter
    TRIGGER_POINT_USAGE C 10 Usage`),
  BAPI_ORDER_SUBOPERATION: S(`
    ROUTING_NO N 10 Routing number of operations
    COUNTER N 8 Counter
    OPERATION_NUMBER C 4 Operation
    SUBOPERATION C 4 Sub-operation`),
  BAPI_PP_ORDER_CREATE: S(`
    MATERIAL C 18 Material
    PLANT C 4 Plant
    PLANNING_PLANT C 4 Planning plant
    ORDER_TYPE C 4 Order type
    BASIC_START_DATE D 8 Basic start date
    BASIC_START_TIME T 6 Basic start time
    BASIC_END_DATE D 8 Basic finish date
    BASIC_END_TIME T 6 Basic finish time
    QUANTITY P 13.3 Order quantity
    SCRAP_QUANTITY P 13.3 Scrap quantity
    QUANTITY_UOM C 3 Unit
    QUANTITY_UOM_ISO C 3 Unit ISO
    PRIORITY C 1 Priority
    MRP_CONTROLLER C 3 MRP controller
    PROD_SCHEDULER C 3 Production scheduler
    ORDER_NUMBER C 12 Order (external number)
    ROUTING_TYPE C 1 Task list type
    ROUTING_GROUP C 8 Routing group
    ROUTING_COUNTER C 2 Group counter
    BOM_USAGE C 1 BOM usage
    BOM_ALTERNATIVE C 2 Alternative BOM
    STORAGE_LOCATION C 4 Storage location
    SALES_ORDER C 10 Sales order
    SALES_ORDER_ITEM N 6 Sales order item
    EXPLOSION_DATE D 8 Explosion date`),
  BAPI_PP_ORDER_CHANGE: S(`
    BASIC_START_DATE D 8 Basic start date
    BASIC_START_TIME T 6 Basic start time
    BASIC_END_DATE D 8 Basic finish date
    BASIC_END_TIME T 6 Basic finish time
    QUANTITY P 13.3 Order quantity
    SCRAP_QUANTITY P 13.3 Scrap quantity
    PRIORITY C 1 Priority
    MRP_CONTROLLER C 3 MRP controller
    PROD_SCHEDULER C 3 Production scheduler
    STORAGE_LOCATION C 4 Storage location
    UNLOADING_POINT C 25 Unloading point
    GOODS_RECIPIENT C 12 Goods recipient`),
  BAPI_PP_ORDER_CHANGEX: S(`
    BASIC_START_DATE C 1 Changed
    BASIC_START_TIME C 1 Changed
    BASIC_END_DATE C 1 Changed
    BASIC_END_TIME C 1 Changed
    QUANTITY C 1 Changed
    SCRAP_QUANTITY C 1 Changed
    PRIORITY C 1 Changed
    MRP_CONTROLLER C 1 Changed
    PROD_SCHEDULER C 1 Changed
    STORAGE_LOCATION C 1 Changed
    UNLOADING_POINT C 1 Changed
    GOODS_RECIPIENT C 1 Changed`),
  BAPI_ORDER_KEY: S(`
    ORDER_NUMBER C 12 Order`),
  BAPI_ORDER_RETURN: S(`
    ORDER_NUMBER C 12 Order
    TYPE C 1 Message type
    ID C 20 Message class
    NUMBER N 3 Message number
    MESSAGE C 220 Message text
    LOG_NO C 20 Application log number
    LOG_MSG_NO N 6 Application log message
    MESSAGE_V1 C 50 Variable 1
    MESSAGE_V2 C 50 Variable 2
    MESSAGE_V3 C 50 Variable 3
    MESSAGE_V4 C 50 Variable 4`),
  BAPI_ORDER_APPLICATION_LOG: S(`
    ORDER_NUMBER C 12 Order
    MSGTY C 1 Type
    MSGID C 20 Class
    MSGNO N 3 Number
    MESSAGE C 220 Text`),
  /* ranges used by BAPI_PRODORD_GET_LIST */
  BAPI_ORDER_NUMBER_RANGE: S(`
    SIGN C 1 Sign
    OPTION C 2 Option
    LOW C 12 From
    HIGH C 12 To`),
  BAPI_ORDER_MATERIAL_RANGE: S(`
    SIGN C 1 Sign
    OPTION C 2 Option
    LOW C 18 From
    HIGH C 18 To`),
  BAPI_ORDER_PLANT_RANGE: S(`
    SIGN C 1 Sign
    OPTION C 2 Option
    LOW C 4 From
    HIGH C 4 To`),
  BAPI_ORDER_TYPE_RANGE: S(`
    SIGN C 1 Sign
    OPTION C 2 Option
    LOW C 4 From
    HIGH C 4 To`),
  BAPI_ORDER_MRP_RANGE: S(`
    SIGN C 1 Sign
    OPTION C 2 Option
    LOW C 3 From
    HIGH C 3 To`),
  BAPI_ORDER_SCHED_RANGE: S(`
    SIGN C 1 Sign
    OPTION C 2 Option
    LOW C 3 From
    HIGH C 3 To`),
  /* confirmations */
  BAPI_PP_TIMETICKET: S(`
    CONF_NO N 10 Confirmation
    CONF_CNT N 8 Counter
    ORDERID C 12 Order
    SEQUENCE C 6 Sequence
    OPERATION C 4 Operation
    SUB_OPER C 4 Sub-operation
    CAPA_CATEGORY C 3 Capacity category
    SPLIT I 10 Split
    FIN_CONF C 1 Final confirmation (X final, blank partial, 1 automatic)
    CLEAR_RES C 1 Clear open reservations
    POSTG_DATE D 8 Posting date
    PLANT C 4 Plant
    WORK_CNTR C 8 Work center
    DEV_REASON C 4 Variance reason
    CONF_TEXT C 40 Confirmation text
    CONF_QUAN_UNIT C 3 Unit
    CONF_QUAN_UNIT_ISO C 3 Unit ISO
    YIELD P 13.3 Yield
    SCRAP P 13.3 Scrap
    REWORK P 13.3 Rework
    CONF_ACTI_UNIT1 C 3 Unit 1
    CONF_ACTIVITY1 P 13.3 Activity 1 (setup)
    NO_REMN_ACTI1 C 1 No remaining activity 1
    CONF_ACTI_UNIT2 C 3 Unit 2
    CONF_ACTIVITY2 P 13.3 Activity 2 (machine)
    NO_REMN_ACTI2 C 1 No remaining activity 2
    CONF_ACTI_UNIT3 C 3 Unit 3
    CONF_ACTIVITY3 P 13.3 Activity 3 (labour)
    NO_REMN_ACTI3 C 1 No remaining activity 3
    EXEC_START_DATE D 8 Execution start date
    EXEC_START_TIME T 6 Execution start time
    EXEC_FIN_DATE D 8 Execution finish date
    EXEC_FIN_TIME T 6 Execution finish time
    PERS_NO N 8 Personnel number
    EX_CREATED_BY C 12 Created by (external)`),
  BAPI_LINK_CONF_GOODSMOV: S(`
    INDEX_CONFIRM I 10 Time ticket row
    INDEX_GOODSMOV I 10 Goods movement row`),
  BAPI_CORU_RETURN: S(`
    TYPE C 1 Message type
    ID C 20 Message class
    NUMBER N 3 Message number
    MESSAGE C 220 Message text
    LOG_NO C 20 Application log number
    LOG_MSG_NO N 6 Application log message
    MESSAGE_V1 C 50 Variable 1
    MESSAGE_V2 C 50 Variable 2
    MESSAGE_V3 C 50 Variable 3
    MESSAGE_V4 C 50 Variable 4
    PARAMETER C 32 Parameter
    ROW I 10 Row
    FIELD C 30 Field
    SYSTEM C 10 Logical system
    FLG_LOCKED C 1 Object locked
    CONF_NO N 10 Confirmation
    CONF_CNT N 8 Counter`),
  /* goods movements */
  BAPI2017_GM_HEAD_01: S(`
    PSTNG_DATE D 8 Posting date
    DOC_DATE D 8 Document date
    REF_DOC_NO C 16 Reference
    BILL_OF_LADING C 16 Bill of lading
    GR_GI_SLIP_NO C 10 GR/GI slip
    PR_UNAME C 12 User
    HEADER_TXT C 25 Header text`),
  BAPI2017_GM_CODE: S(`
    GM_CODE C 2 Goods movement code`),
  BAPI2017_GM_HEAD_RET: S(`
    MAT_DOC C 10 Material document
    DOC_YEAR N 4 Year`),
  BAPI2017_GM_ITEM_CREATE: S(`
    MATERIAL C 18 Material
    PLANT C 4 Plant
    STGE_LOC C 4 Storage location
    BATCH C 10 Batch
    MOVE_TYPE C 3 Movement type
    STCK_TYPE C 1 Stock type
    SPEC_STOCK C 1 Special stock
    VENDOR C 10 Vendor
    CUSTOMER C 10 Customer
    SALES_ORD C 10 Sales order
    S_ORD_ITEM N 6 Sales order item
    ENTRY_QNT P 13.3 Quantity
    ENTRY_UOM C 3 Unit
    ENTRY_UOM_ISO C 3 Unit ISO
    PO_NUMBER C 10 Purchase order
    PO_ITEM N 5 Purchase order item
    ITEM_TEXT C 50 Item text
    COSTCENTER C 10 Cost center
    ORDERID C 12 Order
    ORDER_ITNO N 4 Order item
    RESERV_NO N 10 Reservation
    RES_ITEM N 4 Reservation item
    WITHDRAWN C 1 Final issue
    MOVE_MAT C 18 Receiving material
    MOVE_PLANT C 4 Receiving plant
    MOVE_STLOC C 4 Receiving storage location
    MVT_IND C 1 Movement indicator (F order, B purchase order, blank other)
    NO_MORE_GR C 1 Delivery completed
    REF_DOC_YR N 4 Reference document year
    REF_DOC C 10 Reference document
    REF_DOC_IT N 4 Reference document item`),
  BAPI2017_GM_SERIALNUMBER: S(`
    MATDOC_ITM N 4 Item
    SERIALNO C 18 Serial number`),
  BAPI2017_GM_HEAD_02: S(`
    MAT_DOC C 10 Material document
    DOC_YEAR N 4 Year
    TR_EV_TYPE C 2 Transaction type
    DOC_DATE D 8 Document date
    PSTNG_DATE D 8 Posting date
    ENTRY_DATE D 8 Entered on
    ENTRY_TIME T 6 Entered at
    USERNAME C 12 User
    REF_DOC_NO C 16 Reference
    HEADER_TXT C 25 Header text`),
  BAPI2017_GM_ITEM_SHOW: S(`
    MAT_DOC C 10 Material document
    DOC_YEAR N 4 Year
    MATDOC_ITEM N 4 Item
    MATERIAL C 18 Material
    PLANT C 4 Plant
    STGE_LOC C 4 Storage location
    BATCH C 10 Batch
    MOVE_TYPE C 3 Movement type
    MOVE_TYPE_TXT C 20 Movement type text
    ENTRY_QNT P 13.3 Quantity
    ENTRY_UOM C 3 Unit
    ENTRY_UOM_ISO C 3 Unit ISO
    ORDERID C 12 Order
    RESERV_NO N 10 Reservation
    RES_ITEM N 4 Reservation item
    COSTCENTER C 10 Cost center
    MVT_IND C 1 Movement indicator
    AMOUNT_LC P 13.2 Amount
    CURRENCY C 5 Currency
    ITEM_TEXT C 50 Item text`),
  BAPI2017_GM_ITEM_04: S(`
    MATDOC_ITEM N 4 Item`),
  /* sales orders */
  BAPIORDERS: S(`
    SD_DOC C 10 Sales document
    ITM_NUMBER N 6 Item
    MATERIAL C 18 Material
    SHORT_TEXT C 40 Description
    DOC_TYPE C 4 Document type
    DOC_DATE D 8 Document date
    REQ_QTY P 15.3 Order quantity
    REQ_DATE D 8 Requested delivery date
    PURCH_NO C 20 Customer purchase order
    SOLD_TO C 10 Sold-to party
    NAME C 35 Customer name
    DLV_QTY P 15.3 Delivered quantity
    BASE_UOM C 3 Unit
    NET_PRICE P 11.2 Net price
    NET_VALUE P 15.2 Net value
    CURRENCY C 5 Currency
    DOC_STATUS C 1 Overall status
    SALES_ORG C 4 Sales organization
    DISTR_CHAN C 2 Distribution channel
    DIVISION C 2 Division
    PLANT C 4 Plant
    STORE_LOC C 4 Storage location
    REASON_REJ C 2 Reason for rejection`),
  /* function interface (RFC_GET_FUNCTION_INTERFACE) */
  RFC_FUNINT: S(`
    PARAMCLASS C 1 Class (I export to SAP, E import from SAP, C changing, T table, X exception)
    PARAMETER C 30 Parameter
    TABNAME C 30 Structure
    FIELDNAME C 30 Field
    EXID C 1 ABAP type
    POSITION I 10 Position
    OFFSET I 10 Offset
    INTLENGTH I 10 Length
    DECIMALS I 10 Decimals
    DEFAULT C 21 Default
    PARAMTEXT C 79 Text
    OPTIONAL C 1 Optional`)
};

export type TableName = keyof typeof TABLES;
export type TableRow<T extends TableName> = NonNullable<(typeof TABLES)[T]['row']>;
export type StructName = keyof typeof STRUCTS;
export type StructRow<S extends StructName> = NonNullable<(typeof STRUCTS)[S]['row']>;
/* a row as a caller passes it in: any of its fields, as a string or number (normalize() fills the rest) */
export type RowInput<R> = { readonly [K in keyof R]?: Value | null | undefined };

export const isTable = (tab: string): tab is TableName => Object.hasOwn(TABLES, tab);
export const isStruct = (name: string): name is StructName => Object.hasOwn(STRUCTS, name);
/* the definition of a table / the fields of a structure by a name a caller sent (undefined when there is none) */
export const tableDef = (tab: string): TableDef | undefined => (isTable(tab) ? TABLES[tab] : undefined);
export const structFields = (name: string): StructDef | undefined => (isStruct(name) ? STRUCTS[name] : undefined);

/* the table's key fields (names) */
export const keyFields = (tab: TableName): string[] => TABLES[tab].fields.slice(0, TABLES[tab].key).map(f => f.name);
export const fieldMap = (fields: readonly Field[]): Record<string, Field> => Object.fromEntries(fields.map(f => [f.name, f]));
