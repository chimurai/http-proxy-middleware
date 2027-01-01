import type * as https from 'https';
import type * as net from 'net';
import type * as express from 'express';
import type { Filter, Request, RequestHandler, Response, Options } from './types';
import * as httpProxy from 'http-proxy';
import { createConfig, Config } from './config-factory';
import * as contextMatcher from './context-matcher';
import * as handlers from './_handlers';
import * as trailer from './_trailer';
import { removeRequestTrailerHeader } from './utils/headers';
import { getArrow, getInstance } from './logger';
import * as PathRewriter from './path-rewriter';
import * as Router from './router';
export class HttpProxyMiddleware {
  private logger = getInstance();
  private config: Config;
  private wsInternalSubscribed = false;
  private serverOnCloseSubscribed = false;
  private proxyOptions: Options;
  private proxy: httpProxy;
  private pathRewriter;

  constructor(context: Filter | Options, opts?: Options) {
    this.config = createConfig(context, opts);
    this.proxyOptions = this.config.options;

    // create proxy
    this.proxy = httpProxy.createProxyServer({});
    this.logger.info(`[HPM] Proxy created: ${this.config.context}  -> ${this.proxyOptions.target}`);

    this.pathRewriter = PathRewriter.createPathRewriter(this.proxyOptions.pathRewrite); // returns undefined when "pathRewrite" is not provided

    // subscribe first, so user handlers see the sanitized proxyReq and proxyRes
    trailer.init(this.proxy, this.proxyOptions);

    // attach handler to http-proxy events
    handlers.init(this.proxy, this.proxyOptions);

    // log errors for debug purpose
    this.proxy.on('error', this.logError);

    // https://github.com/chimurai/http-proxy-middleware/issues/19
    // expose function to upgrade externally
    (this.middleware as any).upgrade = (req, socket, head) => {
      if (!this.wsInternalSubscribed) {
        this.handleUpgrade(req, socket, head);
      }
    };
  }

  // https://github.com/Microsoft/TypeScript/wiki/'this'-in-TypeScript#red-flags-for-this
  public middleware: RequestHandler = async (
    req: Request,
    res: Response,
    next: express.NextFunction
  ) => {
    if (this.shouldProxy(this.config.context, req)) {
      try {
        const activeProxyOptions = await this.prepareProxyRequest(req);
        this.assertHasTarget(activeProxyOptions);
        this.proxy.web(req, res, activeProxyOptions);
      } catch (err) {
        next(err);
      }
    } else {
      next();
    }

    /**
     * Get the server object to subscribe to server events;
     * 'upgrade' for websocket and 'close' for graceful shutdown
     *
     * NOTE:
     * req.socket: node >= 13
     * req.connection: node < 13 (Remove this when node 12/13 support is dropped)
     */
    const server: https.Server = ((req.socket ?? req.connection) as any)?.server;

    if (server && !this.serverOnCloseSubscribed) {
      server.on('close', () => {
        this.logger.info('[HPM] server close signal received: closing proxy server');
        this.proxy.close();
      });
      this.serverOnCloseSubscribed = true;
    }

    if (this.proxyOptions.ws === true) {
      // use initial request to access the server object to subscribe to http upgrade event
      this.catchUpgradeRequest(server);
    }
  };

  private catchUpgradeRequest = (server: https.Server) => {
    if (!this.wsInternalSubscribed) {
      server.on('upgrade', this.handleUpgrade);
      // prevent duplicate upgrade handling;
      // in case external upgrade is also configured
      this.wsInternalSubscribed = true;
    }
  };

  private handleUpgrade = async (req: Request, socket: net.Socket, head: Buffer) => {
    // Guard every upgrade socket, including unmatched ones left for another middleware.
    // The guard is removed when the socket closes.
    const releaseSocketGuard = this.guardUpgradeSocket(req, socket);

    // Leave unmatched sockets available for another middleware on the same server.
    if (!this.shouldProxy(this.config.context, req)) {
      return;
    }

    try {
      const activeProxyOptions = await this.prepareProxyRequest(req);
      this.assertHasTarget(activeProxyOptions);

      this.logger.info('[HPM] Upgrading to WebSocket');
      this.proxy.ws(req, socket, head, activeProxyOptions);
      // http-proxy installs its own error handler synchronously when ws() is called.
      releaseSocketGuard();
    } catch (err) {
      // This error does not include the URL as the fourth argument as we won't
      // have the URL if this.prepareProxyRequest throws an error.
      this.proxy.emit('error', err, req, socket);
      // Upgrade requests have no response object to finish, so close the socket after a proxy error.
      socket.destroy();
    }
  };

  /**
   * Forward errors of the raw upgrade socket to the proxy 'error' event while async
   * preparation runs, before http-proxy installs its own listener.
   * @return function to remove the guard (safe to call multiple times)
   */
  private guardUpgradeSocket(req: Request, socket: net.Socket): () => void {
    const onSocketError = (err: Error) => {
      this.logger.error(err);
    };
    const release = () => {
      socket.off('error', onSocketError);
      socket.off('close', release);
    };

    socket.on('error', onSocketError);
    socket.once('close', release);

    return release;
  }

  private assertHasTarget(options: Options) {
    if (!options.target && !options.forward) {
      throw new Error('Must provide a proper URL as target');
    }
  }

  /**
   * Determine whether request should be proxied.
   *
   * @private
   * @param  {String} context [description]
   * @param  {Object} req     [description]
   * @return {Boolean}
   */
  private shouldProxy = (context, req: Request): boolean => {
    try {
      const path = req.originalUrl || req.url;
      return contextMatcher.match(context, path, req);
    } catch (error) {
      this.logger.error(error);
      return false;
    }
  };

  /**
   * Apply option.router and option.pathRewrite
   * Order matters:
   *    Router uses original path for routing;
   *    NOT the modified path, after it has been rewritten by pathRewrite
   * @param {Object} req
   * @return {Object} proxy options
   */
  private prepareProxyRequest = async (req: Request) => {
    // https://github.com/chimurai/http-proxy-middleware/issues/17
    // https://github.com/chimurai/http-proxy-middleware/issues/94
    req.url = req.originalUrl || req.url;

    // store uri before it gets rewritten for logging
    const originalPath = req.url;
    const newProxyOptions = Object.assign({}, this.proxyOptions);

    // Apply in order:
    // 1. option.router
    // 2. option.pathRewrite
    await this.applyRouter(req, newProxyOptions);
    await this.applyPathRewrite(req, this.pathRewriter);
    removeRequestTrailerHeader(req, newProxyOptions);

    // debug logging for both http(s) and websockets
    if (this.proxyOptions.logLevel === 'debug') {
      const arrow = getArrow(
        originalPath,
        req.url,
        this.proxyOptions.target,
        newProxyOptions.target
      );
      this.logger.debug(
        '[HPM] %s %s %s %s',
        req.method,
        originalPath,
        arrow,
        newProxyOptions.target
      );
    }

    return newProxyOptions;
  };

  // Modify option.target when router present.
  private applyRouter = async (req: Request, options) => {
    let newTarget;

    if (options.router) {
      newTarget = await Router.getTarget(req, options);

      if (newTarget) {
        this.logger.debug('[HPM] Router new target: %s -> "%s"', options.target, newTarget);
        options.target = newTarget;
      }
    }
  };

  // rewrite path
  private applyPathRewrite = async (req: Request, pathRewriter) => {
    if (pathRewriter) {
      const path = await pathRewriter(req.url, req);

      if (typeof path === 'string') {
        req.url = path;
      } else {
        this.logger.info('[HPM] pathRewrite: No rewritten path found. (%s)', req.url);
      }
    }
  };

  private logError = (err, req: Request, res: Response, target?) => {
    const hostname = req.headers?.host || req.hostname || req.host; // (websocket) || (node0.10 || node 4/5)
    const requestHref = `${hostname}${req.url}`;
    const targetHref = `${target?.href}`; // target is undefined when websocket errors

    const errorMessage = '[HPM] Error occurred while proxying request %s to %s [%s] (%s)';
    const errReference = 'https://nodejs.org/api/errors.html#errors_common_system_errors'; // link to Node Common Systems Errors page

    this.logger.error(errorMessage, requestHref, targetHref, err.code || err, errReference);
  };
}
