/* A link to another page, only for people whose role may open that page (v5.339.0).
   Otherwise nothing, or with `keep` its content without the link. */
import { Link } from 'react-router-dom';
import { useAccess } from '@/hooks/useAccess.js';

export default function GoLink({ to, keep = false, className, children, ...rest }) {
  const access = useAccess();
  if (access.path(String(to).split('?')[0])) return <Link to={to} className={className} {...rest}>{children}</Link>;
  return keep ? <div className={className}>{children}</div> : null;
}
