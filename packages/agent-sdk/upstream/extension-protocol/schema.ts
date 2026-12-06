const keywords = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'anyOf', 'enum', 'minimum', 'maximum', 'minLength', 'minItems', 'maxItems', 'description']);
const types = new Set(['object', 'array', 'string', 'integer', 'number', 'boolean', 'null']);

export function validateSchema(schema: any) {
  jsonValue(schema);
  const visit = (item: any) => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(key => !keywords.has(key))) throw new TypeError('工具 schema 包含不支持的声明');
    if (item.anyOf) {
      if (!Array.isArray(item.anyOf) || !item.anyOf.length || Object.keys(item).some(key => !['anyOf', 'description'].includes(key))) throw new TypeError('工具 anyOf 声明无效');
      item.anyOf.forEach(visit); return;
    }
    if (!types.has(item.type)) throw new TypeError('工具 schema 类型无效');
    const specific = item.type === 'object' ? ['properties', 'required', 'additionalProperties'] : item.type === 'array' ? ['items', 'minItems', 'maxItems'] : item.type === 'string' ? ['minLength'] : ['integer', 'number'].includes(item.type) ? ['minimum', 'maximum'] : [];
    if (Object.keys(item).some(key => !['type', 'description', 'enum', ...specific].includes(key))) throw new TypeError('工具 schema 关键字与类型不匹配');
    if (item.type === 'object') {
      if (!item.properties || typeof item.properties !== 'object' || Array.isArray(item.properties) || !Array.isArray(item.required) || item.required.some(key => typeof key !== 'string' || !Object.hasOwn(item.properties, key)) || typeof item.additionalProperties !== 'boolean') throw new TypeError('工具对象 schema 必须声明 properties、required 和 additionalProperties');
      Object.values(item.properties).forEach(visit);
    }
    if (item.type === 'array') { if (!item.items) throw new TypeError('工具数组 schema 缺少 items'); visit(item.items); }
    if (item.enum !== undefined && (!Array.isArray(item.enum) || !item.enum.length || item.enum.some(value => value !== null && typeof value === 'object' || schemaIssue({ ...item, enum: undefined }, value)))) throw new TypeError('工具 enum 声明无效');
    if (item.minimum !== undefined && (!['integer', 'number'].includes(item.type) || !Number.isFinite(item.minimum))) throw new TypeError('工具 minimum 声明无效');
    if (item.maximum !== undefined && (!['integer', 'number'].includes(item.type) || !Number.isFinite(item.maximum))) throw new TypeError('工具 maximum 声明无效');
    if (item.minLength !== undefined && (item.type !== 'string' || !Number.isSafeInteger(item.minLength) || item.minLength < 0)) throw new TypeError('工具 minLength 声明无效');
    if (item.minItems !== undefined && (item.type !== 'array' || !Number.isSafeInteger(item.minItems) || item.minItems < 0)) throw new TypeError('工具 minItems 声明无效');
    if (item.maxItems !== undefined && (item.type !== 'array' || !Number.isSafeInteger(item.maxItems) || item.maxItems < 0)) throw new TypeError('工具 maxItems 声明无效');
    if (item.description !== undefined && typeof item.description !== 'string') throw new TypeError('工具 description 声明无效');
  };
  visit(schema);
}

export function matches(schema: any, value: any): boolean {
  return schemaIssue(schema, value) === null;
}

export function schemaIssue(schema: any, value: any, path = '$'): string | null {
  if (schema.anyOf) {
    const issues: string[] = [];
    for (const item of schema.anyOf) {
      const issue = schemaIssue(item, value, path);
      if (!issue) return null;
      issues.push(issue);
    }
    return `不符合任一允许的格式：${issues.join('；或 ')}`;
  }
  if (schema.enum && !schema.enum.includes(value)) return `${path}: 必须是 ${JSON.stringify(schema.enum)} 中的值`;
  if (schema.type === 'null') return value === null ? null : `${path}: 必须是 null`;
  if (schema.type === 'array') {
    if (!Array.isArray(value)) return `${path}: 必须是 array`;
    if (schema.minItems !== undefined && value.length < schema.minItems) return `${path}: 至少 ${schema.minItems} 项`;
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${path}: 最多 ${schema.maxItems} 项`;
    const issues: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const issue = schemaIssue(schema.items, value[i], `${path}[${i}]`);
      if (issue) issues.push(issue);
    }
    return issues.length ? issues.join('\n') : null;
  }
  if (schema.type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return `${path}: 必须是 object`;
    const issues: string[] = [];
    for (const key of schema.required) if (!Object.hasOwn(value, key)) issues.push(`${path}.${key}: 缺少必填字段`);
    for (const [key, item] of Object.entries(value)) {
      const child = /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
      if (!Object.hasOwn(schema.properties, key)) { if (schema.additionalProperties !== true) issues.push(`${child}: 不允许额外字段`); continue; }
      const issue = schemaIssue(schema.properties[key], item, child);
      if (issue) issues.push(issue);
    }
    return issues.length ? issues.join('\n') : null;
  }
  if (schema.type === 'integer' ? !Number.isSafeInteger(value) : schema.type === 'number' ? typeof value !== 'number' || !Number.isFinite(value) : typeof value !== schema.type) return `${path}: 必须是 ${schema.type}`;
  if (schema.minimum !== undefined && value < schema.minimum) return `${path}: 不能小于 ${schema.minimum}`;
  if (schema.maximum !== undefined && value > schema.maximum) return `${path}: 不能大于 ${schema.maximum}`;
  if (schema.minLength !== undefined && value.length < schema.minLength) return `${path}: 长度不能小于 ${schema.minLength}`;
  return null;
}

export function jsonValue(value: any, ancestors = new Set<any>()) {
  if (value === null || ['string', 'boolean'].includes(typeof value) || typeof value === 'number' && Number.isFinite(value)) return;
  if (!value || typeof value !== 'object' || ancestors.has(value) || !Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError('工具结果必须是无损可序列化的 JSON 数据');
  ancestors.add(value);
  if (Array.isArray(value)) { for (const item of value) jsonValue(item, ancestors); }
  else { for (const item of Object.values(value)) jsonValue(item, ancestors); }
  ancestors.delete(value);
}
