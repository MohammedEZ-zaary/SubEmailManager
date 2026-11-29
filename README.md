# SubEmailManager
Email Sub Manager stores and manages email subscription lists using the structure documented in example-data-schema.json.

Email Sub Manager stores and manages email subscription lists using the structure
documented in example-data-schema.json. Create lists by pasting tab-separated rows
copied from Excel or semicolon-separated raw text using a fixed column order.
Rows may omit proxy and port columns entirely; missing proxy ports default to
0000 while other missing values remain empty, and a missing auth_code: prefix is
added automatically. A provided proxy list can be
assigned during list creation. Existing lists can use Assign proxies to apply the
proxy list in record order; confirmation is required to reuse proxies when there
are fewer proxies than records or to use only the first proxies when there are more.
use Update records to match pasted rows by email and update one selected field;
changed records are stamped with the field name and edit time. Each email record
stores its creation time and a change_history containing the previous value, new
value, and timestamp whenever a tracked field changes. Use History on a record to
review its creation date and recorded field changes.

View records as a full table, raw delimited text, or a read-only Detail view. Detail
view shows each record's current fields and commit-style previous/new value lines;
records with tracked changes are highlighted. Older history entries without a
stored new value infer it from the next change or current record value. Copy either
data format and export a list as an Excel workbook. Raw copy includes Email,
Password, Proxy, Proxy port, and Authentication code; Excel copy and export include all seven data fields. The
Main, Insights, and Settings sections are available from the sidebar; Insights holds
the summary cards. Settings > Appearance provides light/dark mode and a custom
accent color, saved with the app data. Settings also contains the action library.
Lists sharing a tag are grouped under a collapsible tag in the
sidebar. Search matches list names, tags, email addresses, proxies, proxy ports,
and backup email addresses. The main view and sidebar scroll independently within
the window height. Autosaved working data is stored in data/data.json in the
project folder; existing data from Electron's application data folder is migrated
there on first launch. Open JSON and
Save JSON remain available for import and export. The example schema is read-only
and is never used as the application's save destination.
Reusable day-based actions can be maintained and assigned to lists. If the action
library is empty the first time data is initialized, it is populated with the
reference actions; later library changes, including removing all actions, persist.

Passwords, authentication codes, and previous/new values in change_history are
stored in data.json. Copied and exported records include the fields defined for
each view. Protect the local data file and any exported workbooks.
