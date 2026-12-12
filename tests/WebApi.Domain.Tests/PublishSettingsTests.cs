using Microsoft.Extensions.Configuration;
using WebApi.Infrastructure.Releases;
using Xunit;

namespace WebApi.Domain.Tests;

public sealed class PublishSettingsTests
{
    [Theory]
    [InlineData(null,24)]
    [InlineData("1",1)]
    [InlineData("6",6)]
    [InlineData("8760",8760)]
    public void ApprovalSlaUsesDefaultOrValidatedOverride(string? value,int expected)
    {
        var configuration=new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string,string?>{{"Approval:SlaHours",value}}).Build();
        Assert.Equal(expected,PublishSettings.Read(configuration).ApprovalSlaHours);
    }

    [Theory]
    [InlineData("")]
    [InlineData("0")]
    [InlineData("-1")]
    [InlineData("8761")]
    [InlineData("6.5")]
    [InlineData(" 6 ")]
    [InlineData("unlimited")]
    [InlineData("2147483648")]
    public void ExplicitInvalidApprovalSlaIsRejected(string value)
    {
        var configuration=new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string,string?>{{"Approval:SlaHours",value}}).Build();
        Assert.Throws<InvalidOperationException>(()=>PublishSettings.Read(configuration));
    }
}
