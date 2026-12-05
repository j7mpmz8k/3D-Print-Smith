# CS 2610 Final Project Proposal

Tell me what you'd like to build. The goal is to build a fully functioning and well-designed web app with a database backing. Build something you want to build or play with -- have fun with it. I should be able to get in there and use it fully.

The goal in this proposal is to think through scope, feasibility, and technical depth up front. Be concise: bullet points and short paragraphs are fine, and you do not need detailed designs or code, just enough detail for me to judge feasibility and fit with the course.

Keep the document sized to roughly 1 printed page.

Write your proposal for the CS 2610 final project as a `PROPOSAL.md` file before you start building. Once I approve it, do not change it: keep it in the root of your project as the record of what you set out to build. Use it as the starting point for your project's `README.md`, which you will keep up to date as your project changes.

## What Is the Project

Your proposal must describe your project, including:

- **Project Overview** — What are you building? Why? What problem does it solve?
- **Feature List and Scope** — A high-level list of the main features. Mark which features are core and which are stretch goals. Then include an explicit statement of scope: why the project is appropriately sized.
- **Target Audience** — Who the application is for and what they will use it to do.
- **Team Makeup** — Who is on the team and how will the work be divided.

## Technical Requirements

I am flexible about what your project looks like, but it must demonstrate what you have learned in this course. Your proposal must explain how your project meets each of these requirements and how it builds on what you learned in this class.

- **Stack** — A React single-page application (client-side routing, no full-page reloads) that consumes an Express API returning `.json` backed by PostgreSQL. The server should not render your pages; at most, it serves the initial HTML page that loads the SPA. Briefly describe the main React views, Express API endpoints, and database tables and relationships.
- **Substitutions** — I'm open to replacing part of the stack, provided you give a good reason and a direct trade-out that fills the same role (e.g., Vue for React, Fast-API for Express, MySQL for PostgreSQL). Name each substitution and explain why you are making it. Dropping a piece with nothing in its place is not a substitution.
- **Meaningful Database Use** — The database must be central to your application, not a trivial add-on.

## AI Use

AI is not only allowed, it is strongly encouraged. Please make heavy use of agentic AI tools (e.g., Claude Code, Codex, Cursor's agent mode). Use these tools to build something more ambitious and polished than you could by hand. You are still responsible for understanding and being able to explain everything you submit.

In your proposal, describe how you plan to use AI tools: which tools, what tasks you will hand off to them, and how you will verify their output. Also note what you will need to learn and any risks or open questions.

## Final Project Submission Requirements

Your final project must be easy for me to run or view. You will submit it in one of two ways; state in your proposal which one you plan to use:

- **Hosted** — A link to the live site plus a link to its code repository.
- **Zip File** — Like the other assignments; it must run with
  ```
  npm install
  npm run migrate
  npm run client-dev
  npm run server-dev
  ```

## Working in Teams

You may work alone or on a small team. If you work on a team:

- **Team Size** — No restrictions.
- **Scope Expectations** — Team projects should be larger in scope, feature set, and polish than solo projects. Your scope statement should make clear that the project is appropriately sized for the number of people on your team.
- **Roles** — List every team member in your proposal and describe how you will divide the work.
- **Shared Responsibility** — Every team member should contribute meaningfully and be able to explain how the whole application works, not just their own part.
- **Canvas Teams** — Every team member must join the same final project team on Canvas so that I can see your group membership.
- **One Submission** — Only one team member submits the proposal (and later, the final project). Canvas will count that submission for everyone on the same Canvas team.

## Proposal Acceptance

To earn points for this assignment, your proposal must be approved by me. I will review it and either accept it or request changes.

- **Accepted** — You (and your team, if applicable) receive full points.
- **Changes Requested** — You initially receive a zero, along with feedback explaining what needs to be changed, clarified, or expanded.
- **Resubmissions** — Revise your `PROPOSAL.md` based on my feedback and resubmit. Once I accept it, your score will be updated to full points, and the approved version is final.

## Proposal Submission Requirements

Upload your `PROPOSAL.md` to this Canvas assignment.
