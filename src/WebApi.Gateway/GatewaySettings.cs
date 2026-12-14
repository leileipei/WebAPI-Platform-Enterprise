namespace WebApi.Gateway;
public sealed record GatewaySettings(Guid EnvironmentId,string NodeName,string SecretFile,string LkgDirectory,Uri ControlPlaneUrl,bool AutomaticUpdates,Guid InstanceId,bool RedisNotifications=true)
{
    internal GatewayHttpsHandoff? HttpsHandoff { get; private init; }
    internal Uri StorageControlPlane => HttpsHandoff is null ? ControlPlaneUrl : GatewayHttpsHandoff.Original;

    public static GatewaySettings Read(IConfiguration config)
    {
        if(!Guid.TryParse(config["Gateway:EnvironmentId"],out var env)||env==Guid.Empty||string.IsNullOrWhiteSpace(config["Gateway:NodeName"])||string.IsNullOrWhiteSpace(config["Gateway:SecretFile"])||string.IsNullOrWhiteSpace(config["Gateway:LkgDirectory"])||!Uri.TryCreate(config["Gateway:ControlPlaneUrl"],UriKind.Absolute,out var url)||url.Scheme is not ("http" or "https")||url.UserInfo.Length>0) throw new InvalidOperationException("Gateway requires explicit environment, node name, secret file, LKG directory and control plane URL.");
        var node = config["Gateway:NodeName"]!;
        return new(env,node,config["Gateway:SecretFile"]!,config["Gateway:LkgDirectory"]!,url,config["Gateway:AutomaticUpdates"]!="false",Guid.NewGuid(),config["Gateway:RedisNotifications"]!="false")
        {
            HttpsHandoff = GatewayHttpsHandoff.Read(config, env, node)
        };
    }
}
