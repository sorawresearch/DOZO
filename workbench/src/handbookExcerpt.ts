// Leave room for other matches in the narrow search column.
export function handbookExcerpt(content: string, query: string) {
  const limit = 110;
  if (content.length <= limit) return content;
  const match = content.toLowerCase().indexOf(query.toLowerCase());
  const start = match < limit / 2 ? 0 : Math.min(match - 30, content.length - limit);
  const end = start + limit;
  let excerpt = content.slice(start, end);
  if (start) excerpt = "…" + excerpt.replace(/^[a-z0-9]{1,20}\s+/i, "").trimStart();
  if (end < content.length) excerpt = excerpt.replace(/\s+[a-z0-9]{1,20}$/i, "") + "…";
  return excerpt;
}
